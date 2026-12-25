// The ESP32 bridge's C code against the same fake charger as the web editor. Needs gcc; skipped without one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OUTPUT, generate } from '../scripts/esp32-fields.ts';
import { batteryType, getDisplayName, getField, parseBak } from '../src/core/bak.ts';
import { DX8 } from '../src/core/chargers.ts';
import { FIELDS, appliesTo, fieldFor, findOption } from '../src/core/fields.ts';
import { DX8_SYSTEM, getSystem } from '../src/core/system.ts';
import { firmwareText } from '../src/core/usb.ts';
import { FakeCharger } from './fake-charger.ts';

test('the generated tables of the ESP32 bridge match src/core', () => {
  assert.equal(readFileSync(OUTPUT, 'utf8'), generate(), 'run: npm run esp32:fields');
});

const esp32 = fileURLToPath(new URL('../esp32', import.meta.url));
const skip = spawnSync('gcc', ['--version']).status !== 0 && 'no gcc';

interface Message { topic: string; payload: string; retain: boolean }

async function withBridge(work: (charger: FakeCharger, run: (command: string) => Promise<{ ok: boolean; messages: Message[] }>) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-'));
  const binary = join(dir, 'host');
  const core = join(esp32, 'main/core');
  execFileSync('gcc', ['-std=gnu11', '-Wall', '-Wextra', '-I', core, join(core, 'charger.c'), join(core, 'bridge.c'), join(esp32, 'test/host.c'), '-lm', '-o', binary]);
  const child = spawn(binary, { stdio: ['pipe', 'pipe', 'inherit'] });
  const charger = new FakeCharger();
  let messages: Message[] = [];
  let ok = true;
  let done: (() => void) | null = null;
  let waiting = false;
  let pending = '';
  let queue = Promise.resolve();
  const handle = async (line: string) => {
    if (line === '?') { waiting = true; done?.(); return; }
    if (line === 'D') charger.drain();
    else if (line === 'R') {
      const reply = await charger.receive();
      child.stdin.write(reply ? `${Buffer.from(reply).toString('hex')}\n` : '-\n');
    } else if (line.startsWith('S ')) await charger.send(Uint8Array.from(Buffer.from(line.slice(2), 'hex')));
    else if (line.startsWith('B ')) ok = line === 'B 1';
    else if (line.startsWith('P ')) {
      const [, retain, topic, ...rest] = line.split(' ');
      messages.push({ topic: topic!, payload: rest.join(' '), retain: retain === '1' });
    }
  };
  child.stdout.on('data', (data: Buffer) => {
    const lines = (pending + data.toString()).split('\n');
    pending = lines.pop()!;
    for (const line of lines) queue = queue.then(() => handle(line));
  });
  const ready = () => new Promise<void>((resolve) => { if (waiting) resolve(); else done = resolve; });
  try {
    await work(charger, async (command) => {
      await ready();
      messages = [];
      ok = true;
      waiting = false;
      done = null;
      child.stdin.write(`${command}\n`);
      await ready();
      return { ok, messages };
    });
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}

const last = (messages: Message[], topic: string) => messages.filter((m) => m.topic === topic).at(-1)?.payload;
const json = (messages: Message[], topic: string) => JSON.parse(last(messages, topic) ?? assert.fail(`no ${topic}`));

test('the bridge tells the states and alerts of a channel', { skip }, () => withBridge(async (charger, run) => {
  await run('attach');
  let { messages } = await run('poll');
  assert.equal(json(messages, 'charger').model, 'DX8');
  assert.equal(json(messages, 'charger').firmware, firmwareText(1109));
  assert.equal(last(messages, 'ch/1/state'), 'ready');
  assert.deepEqual(json(messages, 'ch/1/alert'), { active: false });
  assert.equal(json(messages, 'ch/1/live').input_V, 11.292);
  assert.equal(json(messages, 'ch/1/live').cells, 0);
  assert.equal(json(messages, 'ch/1/live').control, null);

  charger.input.set(0x100 + 55, 7);
  charger.input.set(0x100 + 4, 250);
  charger.input.set(0x100 + 11, 3912);
  ({ messages } = await run('poll'));
  assert.equal(last(messages, 'ch/1/state'), 'charging');
  assert.deepEqual(json(messages, 'ch/1/live').cells_V, [3.912]);
  assert.equal(json(messages, 'ch/1/live').cells, 1);
  for (const [number, name] of [[3, 'O.CC'], [2, 'B.CV'], [4, 'C.CP'], [1, 'O.CV'], [9, 'O.AP'], [12, 'O.PC'], [13, null], [0, null]] as const) {
    charger.input.set(0x100 + 54, number);
    const live = json((await run('poll')).messages, 'ch/1/live');
    assert.deepEqual([live.control_status, live.control], [number, name]);
  }
  assert.equal(json(messages, 'events').to, 'charging');

  charger.input.set(0x100 + 55, 17);
  charger.input.set(0x100 + 4, 0);
  ({ messages } = await run('poll'));
  assert.equal(last(messages, 'ch/1/state'), 'balancing');

  charger.input.set(0x100 + 55, 40);
  charger.input.set(0x100 + 7, 1234);
  ({ messages } = await run('poll'));
  assert.equal(last(messages, 'ch/1/state'), 'finished');
  assert.equal(json(messages, 'ch/1/alert').capacity_mAh, 1234);

  charger.input.set(0x100 + 55, 41);
  charger.input.set(0x100 + 56, 1280);
  ({ messages } = await run('poll'));
  assert.deepEqual(json(messages, 'ch/1/alert'), { active: true, type: 'error', code: 1280, text: 'Low battery voltage' });
  assert.equal(json(messages, 'events').text, 'Low battery voltage');

  charger.ask(1, 18);
  ({ messages } = await run('poll'));
  assert.equal(json(messages, 'ch/1/alert').number, 18);

  charger.input.set(0x100 + 55, 7);
  charger.input.set(0x100 + 4, 100);
  await run('poll');
  ({ messages } = await run('detach'));
  assert.equal(last(messages, 'ch/1/state'), 'offline');
  assert.equal(json(messages, 'ch/1/alert').type, 'connection_lost');
  assert.equal(charger.writes.length, 0, 'polling writes nothing');
}));

test('the bridge gives up on a silent charger and says so', { skip }, () => withBridge(async (charger, run) => {
  await run('attach');
  await run('poll');
  charger.silent = true;
  let result = await run('poll');
  assert.equal(json(result.messages, 'charger').responding, false);
  for (let i = 0; i < 4; i++) result = await run('poll');
  assert.equal(result.ok, false);
  assert.equal(last(result.messages, 'ch/1/state'), 'offline');
}));

test('the bridge reads the memories as the web editor does, and only selects them', { skip }, () => withBridge(async (charger, run) => {
  await run('attach');
  const { ok, messages } = await run('memories');
  assert.ok(ok, last(messages, 'events'));
  const bak = parseBak(charger.bak, DX8);
  assert.deepEqual(json(messages, 'memories').map((m: { slot: number }) => m.slot), bak.order);
  for (const slot of bak.order) {
    const m = json(messages, `memory/${slot}`);
    assert.equal(m.name, getDisplayName(bak, slot).name);
    assert.equal(m.type, batteryType(bak, slot));
    for (const d of FIELDS) {
      if (d.key === 'battery_type' || !appliesTo(d, m.type, DX8) || fieldFor(d, m.type, DX8).unmapped) continue;
      const own = fieldFor(d, m.type, DX8);
      const value = getField(bak, slot, d);
      const expected = findOption(own, value)?.label ?? (value === 0 && own.zeroMeans ? own.zeroMeans : Number(value.toFixed(own.decimals)));
      assert.equal(m.settings[d.key], expected, `${d.key} of memory ${slot}`);
    }
  }
  const setup = json(messages, 'setup').settings;
  for (const d of DX8_SYSTEM) {
    const value = getSystem(charger.bak, d);
    assert.equal(setup[d.key], d.options?.find((o) => o.value === value)?.label ?? (value === 0 && d.zeroMeans ? d.zeroMeans : Number(value.toFixed(d.decimals))), d.key);
  }
  assert.equal(last(messages, 'memory/63'), '', 'a free slot is cleared');
  assert.ok(charger.writes.every(([address]) => address === 0x8001), 'only the memory selection is written');
  assert.equal(charger.selected, 2, 'the selection is put back');
}));

test('the bridge leaves the memories alone while a channel is in use', { skip }, () => withBridge(async (charger, run) => {
  await run('attach');
  charger.input.set(0x200 + 55, 7);
  charger.input.set(0x200 + 4, 100);
  const { ok, messages } = await run('memories');
  assert.equal(ok, false);
  assert.equal(json(messages, 'events').type, 'memories_failed');
  assert.equal(charger.writes.length, 0);
}));

test('the bridge asks again for an answer that got lost while it read the memories', { skip }, () => withBridge(async (charger, run) => {
  await run('attach');
  await run('poll');
  charger.dropped = [charger.requests + 12];
  const { ok, messages } = await run('memories');
  assert.ok(ok, last(messages, 'events'));
  assert.equal(charger.selected, 2);
}));

test('a finished charge is not an alert any more once the charger is unplugged', { skip }, () => withBridge(async (charger, run) => {
  await run('attach');
  charger.input.set(0x100 + 55, 40);
  await run('poll');
  const { messages } = await run('detach');
  assert.deepEqual(json(messages, 'ch/1/alert'), { active: false });
}));

test('an error code is told with the message of the manual, where it has one', { skip }, () => withBridge(async (charger, run) => {
  await run('attach');
  for (const [code, text] of [[0x0f00, 'Battery polarity reversed'], [0x2000, 'AD watchdog error'], [0x0e00, undefined], [0x7f00, undefined]] as const) {
    charger.input.set(0x100 + 55, 0);
    await run('poll');
    charger.input.set(0x100 + 55, 41);
    charger.input.set(0x100 + 56, code);
    const { messages } = await run('poll');
    assert.equal(json(messages, 'ch/1/alert').text, text, String(code));
  }
}));
