import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureCharger, capturedNames } from '../src/core/capture.ts';
import { UsbCharger } from '../src/core/usb.ts';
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
  assert.equal(f.selected, 2);
  assert.match(c.problems.join(), /no longer ready/);
});
