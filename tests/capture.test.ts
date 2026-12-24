import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureCharger, capturedNames } from '../src/core/capture.ts';
import { UsbCharger, type RawAccess } from '../src/core/usb.ts';
import { FakeCharger } from './fake-charger.ts';

const run = (fake: FakeCharger) => captureCharger(new UsbCharger(fake, 20), 'test', '2026-01-01T00:00:00.000Z');
const fake = () => {
  const f = new FakeCharger();
  f.input.set(0, 64); // a model the editor does not know
  for (let i = 1; i <= 6; i++) f.input.set(i, 0x5e5e); // the serial number
  for (const c of [0x100, 0x200]) f.input.set(c + 55, 0);
  return f;
};

test('captures an unknown model and writes only the memory selection', async () => {
  const f = fake();
  const c = await run(f);
  assert.deepEqual(c.problems, []);
  assert.equal(c.info?.deviceId, 64);
  assert.equal(c.memories.length, parseInt(c.list!.slice(0, 2), 16));
  assert.equal(capturedNames(c).length, c.memories.length);
  assert.ok(f.writes.every(([address]) => address === 0x8001));
  assert.equal(f.selected, 2);
  assert.ok(!JSON.stringify(c).includes('5e5e') && !JSON.stringify(c).includes(String(0x5e5e)));
});

test('writes nothing while a channel is in use', async () => {
  const f = fake();
  f.input.set(0x200 + 55, 1);
  const c = await run(f);
  assert.equal(f.writes.length, 0);
  assert.equal(c.memories.length, 0);
  assert.ok(c.setup && c.list);
  assert.match(c.problems.join(), /ready/);
});

test('keeps what it has when the charger stops answering', async () => {
  const f = fake();
  f.lostAt = 12;
  const c = await run(f);
  assert.ok(c.info);
  assert.ok(c.problems.length > 0);
});

test('saves a file that names the problem when nothing is answered', async () => {
  const f = fake();
  f.silent = true;
  const c = await run(f);
  assert.equal(c.info, null);
  assert.match(c.problems.join(), /did not answer/);
});

test('selects no further memory once a channel starts', async () => {
  const f = fake();
  const select = f.send.bind(f);
  f.send = async (q) => {
    await select(q);
    if (f.writes.length === 1) f.input.set(0x100 + 55, 7); // started on the charger after the first memory
  };
  const c = await run(f);
  assert.equal(c.memories.length, 1);
  assert.equal(f.writes.length, 1); // nothing more once it runs, not even to put the selection back
  assert.match(c.problems.join(), /no longer ready/);
  assert.match(c.problems.join(), /it was slot 2/);
});

test('writes nothing while a channel reads as ready but has current', async () => {
  const f = fake();
  f.input.set(0x100 + 4, 5);
  const c = await run(f);
  assert.equal(f.writes.length, 0);
  assert.equal(c.memories.length, 0);
});

test('keeps the model ID when the rest about the model is refused', async () => {
  const f = fake();
  const send = f.send.bind(f);
  f.send = async (q) => {
    const rest = q[2] === 4 && q[3] === 0 && (q[4] === 7 || q[6] === 11);
    if (rest) f.replies.push(Uint8Array.of(4, 0x30, 0x84, 2));
    else await send(q);
  };
  const c = await run(f);
  assert.equal(c.info?.deviceId, 64);
  assert.equal(c.info?.firmware, null);
});

test('saves a block of an odd size without the extra byte', async () => {
  const f = fake();
  f.input.set(9, 0xb3);
  const c = await run(f);
  assert.equal(c.setup?.length, 0xb3 * 2);
});

/** Refuses the reads that `no` picks, as a charger without those registers would. */
function refusing(f: FakeCharger, no: (fn: number, address: number) => boolean): FakeCharger {
  const send = f.send.bind(f);
  f.send = async (q) => {
    if (no(q[2]!, (q[3]! << 8) | q[4]!)) f.replies.push(Uint8Array.of(4, 0x30, q[2]! | 0x80, 2));
    else await send(q);
  };
  return f;
}

test('keeps the part of a channel that arrived, and selects nothing without a status', async () => {
  const f = refusing(fake(), (fn, address) => fn === 4 && address === 0x11e);
  const c = await run(f);
  assert.equal(c.channels[0]?.length, 30);
  assert.equal(f.writes.length, 0);
  assert.match(c.problems.join(), /Channel 1/);
});

test('reads the whole block of each channel, and goes on where the charger refuses the rest', async () => {
  const f = fake();
  f.input.set(0x100 + 200, 374);
  const whole = await run(f);
  assert.deepEqual([whole.blocks?.[0]?.length, whole.blocks?.[1]?.length, whole.blocks?.[0]?.[200]], [256, 256, 374]);
  const c = await run(refusing(fake(), (fn, address) => fn === 4 && address % 0x100 >= 60));
  assert.deepEqual([c.channels[0]?.length, c.blocks?.[0]?.length, c.memories.length], [58, 60, whole.memories.length]);
  assert.match(c.problems.join(), /past register 60/);
});

test('reads the listed memories of a list that arrived in part', async () => {
  const f = refusing(fake(), (fn, address) => fn === 3 && address === 0x881e);
  const c = await run(f);
  assert.equal(c.list?.length, 120);
  assert.equal(c.memories.length, 3);
});

test('reads and selections are refused while the charger is in use otherwise', async () => {
  const usb = new UsbCharger(fake(), 20);
  const first = usb.inspect((raw) => raw.read(4, 0, 1));
  await assert.rejects(usb.inspect(async () => {}), /still being read or written/);
  await first;
});

test('inspect reads only, and selects only a memory that can exist', async () => {
  const f = fake();
  const usb = new UsbCharger(f, 20);
  await assert.rejects(usb.inspect((raw) => raw.read(6 as 3, 0x8001, 5)), /does not read/);
  for (const slot of [-1, 1.5, 64]) await assert.rejects(usb.inspect((raw) => raw.selectMemory(slot)), /no memory/);
  assert.equal(f.writes.length, 0);
});

test('reads the current again with a status that was missing at first', async () => {
  const f = fake();
  const send = f.send.bind(f);
  f.input.set(0x100 + 55, 0x8000);
  f.send = async (q) => {
    await send(q);
    // after the first answer, a program has started but the status does not show it yet
    if (q[2] === 4 && q[3] === 1 && q[4] === 30) { f.input.set(0x100 + 55, 0); f.input.set(0x100 + 4, 50); }
  };
  const c = await run(f);
  assert.equal(c.channels[0]?.[4], 50);
  assert.equal(f.writes.length, 0);
});

test('nothing can be read or selected once the inspection is over', async () => {
  const f = fake();
  const usb = new UsbCharger(f, 20);
  let kept: RawAccess | null = null;
  let late = false;
  await usb.inspect(async (raw) => {
    kept = raw;
    void raw.selectMemory(1).then(() => { late = true; }); // not waited for
  });
  assert.equal(late, true);
  await assert.rejects(kept!.selectMemory(0), /is over/);
  await assert.rejects(kept!.read(4, 0, 1), /is over/);
  assert.equal(f.writes.length, 1);
});
