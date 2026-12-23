import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ORDER_OFFSET, RECORDS_OFFSET, RECORD_SIZE, getField, listRecords } from '../src/core/bak.ts';
import { FIELD_BY_KEY } from '../src/core/fields.ts';
import { isKnownCharger } from '../src/core/review.ts';
import { getSystem } from '../src/core/system.ts';
import { MEMORY_BYTES, UsbCharger, exportSnapshot, firmwareText, importSnapshot, snapshotToBak, type HidLink } from '../src/core/usb.ts';
import { syntheticSetupBak } from './helpers.ts';

/** A DX8 as far as reading goes, holding the synthetic backup. Records every write it receives. */
class FakeCharger implements HidLink {
  bak = syntheticSetupBak();
  input = new Map<number, number>([[0, 0xa6], [7, 1109], [8, 1000], [9, 0xb4], [10, 0xc0]]);
  selected = 2;
  writes: [address: number, value: number][] = [];
  replies: Uint8Array[] = [];
  silent = false;
  ignoreSelect = false;
  chatter = false; // log reports between the answers

  constructor() {
    for (const c of [0x100, 0x200]) {
      this.input.set(c + 5, 11292); this.input.set(c + 9, 294);
      for (let r = 19; r < 27; r++) this.input.set(c + r, 0x8000);
    }
  }

  private holding(a: number): number | null {
    const word = (at: number) => this.bak[at]! | (this.bak[at + 1]! << 8);
    if (a === 0x8001) return this.selected;
    if (a >= 0x8400 && a < 0x8400 + 90) return word(0x200 + (a - 0x8400) * 2);
    if (a >= 0x8800 && a < 0x8800 + 33) return word(ORDER_OFFSET + (a - 0x8800) * 2);
    if (a >= 0x8c00 && a < 0x8c00 + 96) return word(RECORDS_OFFSET + this.selected * RECORD_SIZE + (a - 0x8c00) * 2);
    return null;
  }

  async send(q: Uint8Array): Promise<void> {
    assert.equal(q.length, 64);
    assert.equal(q[1], 0x30);
    if (this.silent) return;
    const fn = q[2]!;
    const address = (q[3]! << 8) | q[4]!;
    const count = q[6]!;
    const answer = (...bytes: number[]) => {
      const r = new Uint8Array(64);
      r.set([bytes.length + 2, 0x30, ...bytes]);
      if (this.chatter) this.replies.push(Uint8Array.of(40, 0x10, 1, ...new Array<number>(61).fill(0)));
      this.replies.push(r);
    };
    if (fn === 0x10) {
      assert.equal(q[0], 10);
      assert.equal(count, 1);
      const value = (q[8]! << 8) | q[9]!;
      this.writes.push([address, value]);
      if (address === 0x8001 && !this.ignoreSelect) this.selected = value;
      answer(fn, q[3]!, q[4]!, 0, count);
      return;
    }
    assert.equal(q[0], 7);
    assert.ok(count <= 30, 'more registers than fit in a report');
    const regs = Array.from({ length: count }, (_, i) => (fn === 4 ? this.input.get(address + i) ?? 0 : this.holding(address + i)));
    if (regs.includes(null)) answer(fn | 0x80, 2);
    else answer(fn, count * 2, ...regs.flatMap((v) => [v! >> 8, v! & 0xff]));
  }

  async receive(): Promise<Uint8Array | null> { return this.replies.shift() ?? null; }
  drain(): void { this.replies = []; }
}

test('USB: a pull gives the same memories, order and setup as the backup of that charger', async () => {
  const fake = new FakeCharger();
  fake.chatter = true;
  const steps: number[] = [];
  const s = await new UsbCharger(fake).pull((done) => steps.push(done));
  const bak = snapshotToBak(s);
  assert.deepEqual(bak.order, [1, 0, 2]);
  for (let slot = 0; slot < 3; slot++) {
    const at = RECORDS_OFFSET + slot * RECORD_SIZE;
    assert.deepEqual(bak.bytes.slice(at, at + MEMORY_BYTES), fake.bak.slice(at, at + MEMORY_BYTES));
  }
  assert.deepEqual(bak.bytes.slice(0x200, 0x2b4), fake.bak.slice(0x200, 0x2b4));
  assert.equal(listRecords(bak)[1]!.name, 'LiPo_test');
  assert.equal(getField(bak, 0, FIELD_BY_KEY.get('charge_current_A')!), 8.9);
  assert.equal(getSystem(bak.bytes, bak.charger.system!.find((d) => d.offset === 0x202)!), 80);
  assert.deepEqual(steps, [0, 1, 2, 3]);
});

test('USB: the only register written is the memory selection, and it is put back', async () => {
  const fake = new FakeCharger();
  await new UsbCharger(fake).pull();
  assert.deepEqual(fake.writes, [[0x8001, 0], [0x8001, 1], [0x8001, 2], [0x8001, 2]]);
  assert.equal(fake.selected, 2);
});

test('USB: nothing is written while a channel is in use', async () => {
  // The run status of either channel, or a current although the status says ready.
  for (const [register, value] of [[0x137, 7], [0x237, 7], [0x104, 150]] as const) {
    const fake = new FakeCharger();
    fake.input.set(register, value);
    await assert.rejects(new UsbCharger(fake).pull(), /Channel \d is in use/);
    assert.deepEqual(fake.writes, []);
  }
});

test('USB: an unknown model or another layout is not pulled', async () => {
  const other = new FakeCharger();
  other.input.set(0, 0xa7);
  await assert.rejects(new UsbCharger(other).pull(), /ID 167\) is not known/);
  const layout = new FakeCharger();
  layout.input.set(10, 0xc4);
  await assert.rejects(new UsbCharger(layout).pull(), /another layout/);
  assert.deepEqual([...other.writes, ...layout.writes], []);
});

test('USB: a memory the charger did not select is never stored under the wrong slot', async () => {
  const fake = new FakeCharger();
  fake.ignoreSelect = true;
  await assert.rejects(new UsbCharger(fake).pull(), /did not select memory 0/);
});

test('USB: after a missing answer the connection is not used again', async () => {
  const fake = new FakeCharger();
  const usb = new UsbCharger(fake, 20);
  fake.silent = true;
  await assert.rejects(usb.info(), /did not answer/);
  fake.silent = false;
  await assert.rejects(usb.info(), /did not answer/);
});

test('USB: channel values', async () => {
  const fake = new FakeCharger();
  const set = (r: number, v: number) => fake.input.set(0x100 + r, v);
  set(4, 0x10000 - 726); set(6, 12281); set(7, 0xfff7); set(8, 0xffff); set(11, 4095); set(12, 4093); set(13, 4093); set(55, 13);
  const c = await new UsbCharger(fake).channel(1);
  assert.deepEqual(c, { run: 13, error: 0, inputV: 11.292, outputV: 12.281, currentA: -7.26, capacityMAh: -9, internalC: 29.4, externalC: 0, cellsMV: [4095, 4093, 4093] });
});

test('USB: backup file round trip, and damaged files are refused', async () => {
  const s = await new UsbCharger(new FakeCharger()).pull();
  const text = exportSnapshot(s, '0.0.0', '2026-01-01T00:00:00.000Z');
  assert.deepEqual(importSnapshot(text), s);
  assert.throws(() => importSnapshot('{}'), /not a USB backup/);
  assert.throws(() => importSnapshot('nonsense'), /not a JSON file/);
  assert.throws(() => importSnapshot(text.replace('"formatVersion": 1', '"formatVersion": 2')), /newer version/);
  const d = JSON.parse(text);
  assert.throws(() => importSnapshot(JSON.stringify({ ...d, memories: d.memories.slice(1) })), /does not match|damaged/);
  assert.throws(() => importSnapshot(JSON.stringify({ ...d, system: d.system.slice(2) })), /damaged: system/);
  assert.throws(() => importSnapshot(JSON.stringify({ ...d, deviceId: 1 })), /does not know/);
});

test('USB: a snapshot is never taken for a .bak that may be edited', async () => {
  assert.equal(isKnownCharger(snapshotToBak(await new UsbCharger(new FakeCharger()).pull())), false);
});

test('USB: firmware as the charger shows it', () => {
  assert.equal(firmwareText(1109), '1.19');
  assert.equal(firmwareText(2108), '2.18');
});
