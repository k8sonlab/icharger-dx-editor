import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ORDER_OFFSET, RECORDS_OFFSET, RECORD_SIZE, getField, listRecords } from '../src/core/bak.ts';
import { CHARGERS } from '../src/core/chargers.ts';
import { canClear, follow, stateText, type Seen } from '../src/core/live.ts';
import { FIELD_BY_KEY, fieldFor } from '../src/core/fields.ts';
import { isKnownCharger } from '../src/core/review.ts';
import { getSystem } from '../src/core/system.ts';
import { ChannelInUseError, MEMORY_BYTES, UsbCharger, WriteError, canWrite, exportSnapshot, firmwareText, importSnapshot, listWith, snapshotToBak, type ChannelStatus, type HidLink } from '../src/core/usb.ts';
import { syntheticSetupBak } from './helpers.ts';

/**
 * A DX8 as far as reading and writing a memory goes, holding the synthetic backup. Records every write it receives.
 * As described by Junsi, 0x8C00 is a copy: reading it loads the stored memory, and only order 5 stores the copy.
 */
class FakeCharger implements HidLink {
  bak = syntheticSetupBak();
  input = new Map<number, number>([[0, 0xa6], [7, 1109], [8, 1000], [9, 0xb4], [10, 0xc0]]);
  selected = 2;
  writes: [address: number, value: number][] = [];
  replies: Uint8Array[] = [];
  silent = false;
  ignoreSelect = false;
  chatter = false; // log reports between the answers
  copy = new Uint8Array(MEMORY_BYTES);
  listCopy = new Uint8Array(66);
  onList: ('store' | 'ignore' | 'damage')[] = []; // what each order to store the list does, then 'store'
  unlocked = false;
  channel = 0; // as selected for an order
  onStop: 'stop' | 'ignore' = 'stop';
  systemCopy = new Uint8Array(0xb4);
  onSystem: ('store' | 'ignore' | 'damage')[] = []; // what each order to store the setup does, then 'store'
  requests = 0;
  lostAt = Infinity; // nothing is answered from this request on; a write that is lost has still arrived
  silentAfter = Infinity; // stops answering once it has received this many writes
  onOrder: 'store' | 'ignore' | 'damage' = 'store';

  constructor() {
    for (const c of [0x100, 0x200]) {
      this.input.set(c + 5, 11292); this.input.set(c + 9, 294);
      for (let r = 19; r < 27; r++) this.input.set(c + r, 0x8000);
    }
  }

  private holding(a: number): number | null {
    const word = (at: number) => this.bak[at]! | (this.bak[at + 1]! << 8);
    if (a === 0x8001) return this.selected;
    if (a === 0x8002) return this.channel;
    if (a >= 0x8400 && a < 0x8400 + 90) {
      this.systemCopy = this.bak.slice(0x200, 0x2b4);
      return word(0x200 + (a - 0x8400) * 2);
    }
    if (a >= 0x8800 && a < 0x8800 + 33) this.listCopy = this.bak.slice(ORDER_OFFSET, ORDER_OFFSET + 66);
    if (a >= 0x8800 && a < 0x8800 + 33) return word(ORDER_OFFSET + (a - 0x8800) * 2);
    if (a >= 0x8c00 && a < 0x8c00 + 96) {
      const at = RECORDS_OFFSET + this.selected * RECORD_SIZE;
      this.copy = this.bak.slice(at, at + MEMORY_BYTES);
      return word(at + (a - 0x8c00) * 2);
    }
    return null;
  }

  async send(q: Uint8Array): Promise<void> {
    assert.equal(q.length, 64);
    assert.equal(q[1], 0x30);
    if (this.silent) return;
    if (++this.requests >= this.lostAt) this.silent = true; // this one still arrives, but its answer does not
    const fn = q[2]!;
    const address = (q[3]! << 8) | q[4]!;
    const count = q[6]!;
    const answer = (...bytes: number[]) => {
      if (this.silent) return;
      const r = new Uint8Array(64);
      r.set([bytes.length + 2, 0x30, ...bytes]);
      if (this.chatter) this.replies.push(Uint8Array.of(40, 0x10, 1, ...new Array<number>(61).fill(0)));
      this.replies.push(r);
    };
    if (fn === 0x10) {
      assert.equal(q[0], 8 + count * 2);
      assert.equal(q[7], count * 2);
      assert.ok(count <= 28, 'more registers than fit in a report');
      const values = Array.from({ length: count }, (_, i) => (q[8 + 2 * i]! << 8) | q[9 + 2 * i]!);
      const value = values[0]!;
      this.writes.push([address, value]);
      if (address === 0x8001 && !this.ignoreSelect) this.selected = value;
      if (address === 0x8002) this.channel = value;
      if (address === 0x8003) this.unlocked = value === 0x55aa;
      if (address >= 0x8400 && address < 0x8800) values.forEach((v, i) => { this.systemCopy[(address - 0x8400 + i) * 2] = v & 0xff; this.systemCopy[(address - 0x8400 + i) * 2 + 1] = v >> 8; });
      if (address >= 0x8c00) values.forEach((v, i) => { this.copy[(address - 0x8c00 + i) * 2] = v & 0xff; this.copy[(address - 0x8c00 + i) * 2 + 1] = v >> 8; });
      if (address >= 0x8800 && address < 0x8c00) values.forEach((v, i) => { this.listCopy[(address - 0x8800 + i) * 2] = v & 0xff; this.listCopy[(address - 0x8800 + i) * 2 + 1] = v >> 8; });
      if (address === 0x8004) assert.ok([0, 3, 4, 5].includes(value), 'an order that this program must never give');
      if (address === 0x8004 && !this.unlocked) { answer(fn | 0x80, 4); return; }
      if (address === 0x8004 && value === 0 && this.onStop === 'stop') { // as seen on a DX12
        const at = 0x100 * (this.channel + 1);
        const running = this.input.get(at + 55) !== 1;
        this.input.set(at + 55, running ? 1 : 0);
        this.input.set(at + 4, 0);
        if (!running) this.input.set(at + 7, 0);
      }
      if (address === 0x8004 && value === 3) {
        const does = this.onSystem.shift() ?? 'store';
        if (does === 'damage') this.systemCopy[0xa0]! ^= 1; // a byte that is no known setting
        if (does !== 'ignore') this.bak.set(this.systemCopy, 0x200);
      }
      if (address === 0x8004 && value === 4) {
        const does = this.onList.shift() ?? 'store';
        if (does === 'damage') this.listCopy[2]! ^= 1;
        if (does !== 'ignore') this.bak.set(this.listCopy, ORDER_OFFSET);
      }
      if (address === 0x8004 && value === 5) {
        if (this.onOrder === 'damage') this.copy[0x62]! ^= 1;
        if (this.onOrder !== 'ignore') this.bak.set(this.copy, RECORDS_OFFSET + this.selected * RECORD_SIZE);
      }
      if (this.writes.length >= this.silentAfter) { this.silent = true; return; }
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
    const usb = new UsbCharger(fake);
    await assert.rejects(usb.pull(), (e) => e instanceof ChannelInUseError && /Channel \d is in use/.test(e.message));
    assert.equal((await usb.channel(register >> 8)).run, fake.input.get(register - (register & 0xff) + 55) ?? 0); // watching goes on
    assert.deepEqual(fake.writes, []);
  }
});

test('USB: an unknown model or another layout is not pulled', async () => {
  const other = new FakeCharger();
  other.input.set(0, 0xa5);
  await assert.rejects(new UsbCharger(other).pull(), /ID 165\) is not known.*DX8, DX12/);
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

/** The same charger with the DX12's device ID. */
function fakeDx12(): FakeCharger {
  const fake = new FakeCharger();
  fake.input.set(0, 0xa7);
  return fake;
}

test('USB: a DX12 is read with its own limits, and keeps its model in a USB backup', async () => {
  const s = await new UsbCharger(fakeDx12()).pull();
  const text = exportSnapshot(s, '0.0.0', '2026-01-01T00:00:00.000Z');
  assert.equal(JSON.parse(text).charger, 'DX12');
  const bak = snapshotToBak(importSnapshot(text));
  assert.equal(bak.charger.id, 'DX12');
  assert.equal(isKnownCharger(bak), false);
  assert.equal(fieldFor(FIELD_BY_KEY.get('cells')!, 'LiPo', bak.charger).max, 12);
  assert.equal(bak.charger.system!.find((d) => d.key === 'ch1_charge_power_W')!.max, 1200);
});

test('USB: nothing but the selection is written to a firmware that writing was not tried on', async () => {
  for (const c of CHARGERS.filter((x) => x.usb)) {
    const fake = new FakeCharger();
    fake.input.set(0, c.usb!.id);
    fake.input.set(7, 1108);
    const usb = new UsbCharger(fake);
    const s = await usb.pull();
    assert.equal(canWrite(s), false);
    const { old, next } = edit(fake);
    await assert.rejects(usb.writeMemory(1, old, next), /not supported for this charger/);
    await assert.rejects(usb.writeSystem(s.system, s.system), /not supported for this charger/);
    assert.ok(fake.writes.every(([a]) => a === 0x8001));
  }
});

test('USB: the setup of a DX12 is written within its own limits', async () => {
  for (const [watts, id] of [[1200, 0xa7], [1200, 0xa6], [1300, 0xa7]] as const) {
    const fake = new FakeCharger();
    fake.input.set(0, id);
    const old = fake.bak.slice(0x200, 0x2b4);
    const next = Uint8Array.from(old);
    next[0x78] = watts & 0xff; next[0x79] = watts >> 8; // CH-1 charge power limit
    const write = new UsbCharger(fake).writeSystem(old, next);
    if (watts === 1200 && id === 0xa7) {
      await write;
      assert.deepEqual(fake.bak.slice(0x200, 0x2b4), next);
    } else {
      await assert.rejects(write, /CH-1 charge power limit: must be between/);
      assert.deepEqual(fake.bak.slice(0x200, 0x2b4), old);
    }
  }
});

test('USB: every device ID belongs to one model', () => {
  const ids = CHARGERS.flatMap((c) => (c.usb ? [c.usb.id] : []));
  assert.equal(new Set(ids).size, ids.length);
});

test('USB: all 12 cells of a DX12 are shown', async () => {
  const fake = fakeDx12();
  for (let n = 0; n < 12; n++) fake.input.set(0x100 + 11 + n, 3800 + n);
  assert.deepEqual((await new UsbCharger(fake).channel(1)).cellsMV, Array.from({ length: 12 }, (_, n) => 3800 + n));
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
  assert.throws(() => importSnapshot(text.replace('"formatVersion": 1', '"formatVersion": 3')), /newer version/);
  const d = JSON.parse(text);
  assert.throws(() => importSnapshot(JSON.stringify({ ...d, memories: d.memories.slice(1) })), /does not match|damaged/);
  assert.throws(() => importSnapshot(JSON.stringify({ ...d, system: d.system.slice(2) })), /damaged: system/);
  assert.throws(() => importSnapshot(JSON.stringify({ ...d, deviceId: 1 })), /does not know/);
});

test('USB: a snapshot is never taken for a .bak that may be edited', async () => {
  assert.equal(isKnownCharger(snapshotToBak(await new UsbCharger(new FakeCharger()).pull())), false);
});

/** Memory 1 (the user memory of the synthetic backup) as it is and with another capacity. */
function edit(fake: FakeCharger): { old: Uint8Array; next: Uint8Array; stored: () => Uint8Array } {
  const at = RECORDS_OFFSET + RECORD_SIZE;
  const stored = () => fake.bak.slice(at, at + MEMORY_BYTES);
  const next = stored();
  next[0x28] = 0x39; next[0x29] = 0x30;
  return { old: stored(), next, stored };
}

test('USB write: one memory is replaced, everything else stays, and the selection is put back', async () => {
  const fake = new FakeCharger();
  const before = Uint8Array.from(fake.bak);
  const { old, next } = edit(fake);
  await new UsbCharger(fake).writeMemory(1, old, next);
  before.set(next, RECORDS_OFFSET + RECORD_SIZE);
  assert.deepEqual(fake.bak, before);
  assert.deepEqual(fake.writes.map(([a]) => a), [0x8001, 0x8c00, 0x8c1c, 0x8c38, 0x8c54, 0x8003, 0x8004, 0x8003, 0x8001, 0x8001, 0x8001]);
  assert.equal(fake.unlocked, false);
  assert.equal(fake.selected, 2);
});

test('USB write: writing the old version back restores every byte', async () => {
  const fake = new FakeCharger();
  const before = Uint8Array.from(fake.bak);
  const { old, next } = edit(fake);
  const usb = new UsbCharger(fake);
  await usb.writeMemory(1, old, next);
  await usb.writeMemory(1, next, old);
  assert.deepEqual(fake.bak, before);
});

test('USB write: refused before anything but the selection is written', async () => {
  const refused = async (change: (f: FakeCharger) => void, message: RegExp, slot = 1) => {
    const fake = new FakeCharger();
    const { old, next } = edit(fake);
    change(fake);
    const before = Uint8Array.from(fake.bak);
    await assert.rejects(new UsbCharger(fake).writeMemory(slot, old, next), (e: Error) => message.test(e.message) && !(e instanceof WriteError));
    assert.deepEqual(fake.bak, before);
    assert.ok(fake.writes.every(([a]) => a === 0x8001));
  };
  await refused((f) => f.input.set(0x137, 7), /Channel 1 is in use/);
  await refused((f) => f.input.set(0x204, 100), /Channel 2 is in use/);
  await refused((f) => { f.bak[RECORDS_OFFSET + RECORD_SIZE + 0x30]! ^= 1; }, /changed on the charger/);
  await refused((f) => f.input.set(7, 1110), /not supported/);
  await refused((f) => f.input.set(0, 0xa5), /not supported/);
  await refused(() => {}, /has no memory 3/, 3);
  await refused(() => {}, /changed on the charger/, 0); // another memory than the one that was edited
});

test('USB write: built-in memories are refused without a request', async () => {
  const fake = new FakeCharger();
  const builtIn = fake.bak.slice(RECORDS_OFFSET, RECORDS_OFFSET + MEMORY_BYTES);
  const { old } = edit(fake);
  await assert.rejects(new UsbCharger(fake).writeMemory(0, builtIn, builtIn), /Built-in/);
  await assert.rejects(new UsbCharger(fake).writeMemory(1, old, builtIn), /Built-in/); // nor can one be made
  assert.deepEqual(fake.writes, []);
});

test('USB write: a charger that ignores the order is noticed', async () => {
  const fake = new FakeCharger();
  fake.onOrder = 'ignore';
  const { old, next, stored } = edit(fake);
  await assert.rejects(new UsbCharger(fake).writeMemory(1, old, next), (e: WriteError) => /did not store/.test(e.message) && !e.maybeChanged && e.found === null);
  assert.deepEqual(stored(), old);
});

test('USB write: a wrong result is reported with what was found, so that it can be put right', async () => {
  const fake = new FakeCharger();
  fake.onOrder = 'damage';
  const { old, next, stored } = edit(fake);
  const usb = new UsbCharger(fake);
  let found: Uint8Array | null = null;
  await assert.rejects(usb.writeMemory(1, old, next), (e: WriteError) => { found = e.found; return e.maybeChanged; });
  assert.deepEqual(found, stored());
  fake.onOrder = 'store';
  await usb.writeMemory(1, found!, old);
  assert.deepEqual(stored(), old);
});

test('USB write: a connection lost half way says whether the memory may have changed', async () => {
  // Writes in order: select, four blocks, unlock, order, ...
  for (let n = 2; n <= 7; n++) {
    const fake = new FakeCharger();
    const { old, next, stored } = edit(fake);
    fake.silentAfter = n;
    const usb = new UsbCharger(fake, 20);
    await assert.rejects(usb.writeMemory(1, old, next), (e: WriteError) => e instanceof WriteError && e.maybeChanged === (n === 7) && e.found === null);
    assert.equal(usb.usable, false);
    assert.deepEqual(stored(), n === 7 ? next : old);
  }
});

test('USB write: not while another read or write is going on', async () => {
  const fake = new FakeCharger();
  const { old, next } = edit(fake);
  const usb = new UsbCharger(fake);
  const pull = usb.pull();
  await assert.rejects(usb.writeMemory(1, old, next), /still being read/);
  await pull;
});

test('USB write: only for firmware it was made for', () => {
  assert.equal(canWrite({ deviceId: 0xa6, firmware: 1109 }), true);
  assert.equal(canWrite({ deviceId: 0xa6, firmware: 1110 }), false);
  assert.equal(canWrite({ deviceId: 64, firmware: 1109 }), false);
});

/** A copy of memory 1 with another name, listed right after it. */
function addition(fake: FakeCharger): { before: Uint8Array; after: Uint8Array; memory: Uint8Array } {
  const before = fake.bak.slice(ORDER_OFFSET, ORDER_OFFSET + 66);
  const memory = fake.bak.slice(RECORDS_OFFSET + RECORD_SIZE, RECORDS_OFFSET + RECORD_SIZE + MEMORY_BYTES);
  memory.set(Buffer.from('USB_TEST\0'), 2);
  return { before, after: listWith(before, [1, 3, 0, 2]), memory };
}

test('USB add: the memory goes in the next slot and in the list, and nothing else changes', async () => {
  const fake = new FakeCharger();
  const expected = Uint8Array.from(fake.bak);
  const { before, after, memory } = addition(fake);
  const usb = new UsbCharger(fake);
  await usb.addMemory(before, after, memory);
  expected.set(memory, RECORDS_OFFSET + 3 * RECORD_SIZE);
  expected.set([4, 0, 1, 3, 0, 2], ORDER_OFFSET);
  assert.deepEqual(fake.bak, expected);
  assert.equal(fake.selected, 2);
  assert.equal(fake.unlocked, false);
  const bak = snapshotToBak(await usb.pull());
  assert.deepEqual(bak.order.map((s) => listRecords(bak)[s]!.name), ['LiPo_test', 'USB_TEST', 'LiPo', 'LiFe']);
});

test('USB add: taking it back restores the list', async () => {
  const fake = new FakeCharger();
  const { before, after, memory } = addition(fake);
  const usb = new UsbCharger(fake);
  await usb.addMemory(before, after, memory);
  await assert.rejects(usb.deleteMemory(after, before, fake.bak.slice(RECORDS_OFFSET + RECORD_SIZE, RECORDS_OFFSET + RECORD_SIZE + MEMORY_BYTES)), /changed on the charger/);
  await usb.deleteMemory(after, before, memory);
  assert.deepEqual(fake.bak.slice(ORDER_OFFSET, ORDER_OFFSET + 66), before);
  assert.equal((await usb.pull()).memories.length, 3);
});

test('USB add: refused when the list changed, a channel is in use, or the list does more than add one', async () => {
  const refused = async (change: (f: FakeCharger, a: ReturnType<typeof addition>) => void, message: RegExp) => {
    const fake = new FakeCharger();
    const a = addition(fake);
    change(fake, a);
    const stored = Uint8Array.from(fake.bak);
    await assert.rejects(new UsbCharger(fake).addMemory(a.before, a.after, a.memory), (e: Error) => message.test(e.message) && !(e instanceof WriteError));
    assert.deepEqual(fake.bak, stored);
    assert.ok(fake.writes.every(([address]) => address === 0x8001));
  };
  await refused((f) => { f.bak.set([0, 1], ORDER_OFFSET + 2); }, /list was changed/);
  await refused((f) => f.input.set(0x137, 7), /in use/);
  await refused((f) => f.input.set(7, 1110), /not supported/);
  await refused((_, a) => { a.after = listWith(a.before, [1, 3, 2, 0]); }, /more than one memory/); // also moves two
  await refused((_, a) => { a.after[60] = 1; }, /more than one memory/);
  await refused((_, a) => { a.memory[0] = 0; a.memory[1] = 0; }, /your own/);
  await refused((f) => { f.ignoreSelect = true; }, /did not select/);
  assert.throws(() => listWith(new Uint8Array(66), [0, 0]), /damaged/);
});

test('USB add: a memory that was not stored well never gets into the list', async () => {
  const fake = new FakeCharger();
  fake.onOrder = 'damage';
  const { before, after, memory } = addition(fake);
  await assert.rejects(new UsbCharger(fake).addMemory(before, after, memory), (e: WriteError) => /did not store/.test(e.message) && !e.maybeChanged);
  assert.deepEqual(fake.bak.slice(ORDER_OFFSET, ORDER_OFFSET + 66), before);
});

test('USB add: a wrong list is replaced by the old one at once', async () => {
  for (const [onList, message, maybeChanged] of [
    [['ignore'], /did not store the new list/, false],
    [['damage'], /old list was put back/, false],
    [['damage', 'ignore'], /another list/, true],
  ] as const) {
    const fake = new FakeCharger();
    fake.onList = [...onList];
    const { before, after, memory } = addition(fake);
    await assert.rejects(new UsbCharger(fake).addMemory(before, after, memory), (e: WriteError) => message.test(e.message) && e.maybeChanged === maybeChanged);
    assert.equal(String(fake.bak.slice(ORDER_OFFSET, ORDER_OFFSET + 66)) === String(before), !maybeChanged);
  }
});

test('USB add: a connection lost half way says whether the list may have changed', async () => {
  const whole = new FakeCharger();
  const a = addition(whole);
  await new UsbCharger(whole).addMemory(a.before, a.after, a.memory);
  const listOrder = whole.writes.findIndex(([address, value]) => address === 0x8004 && value === 4) + 1;
  for (let n = 2; n <= listOrder; n++) {
    const fake = new FakeCharger();
    fake.silentAfter = n;
    const { before, after, memory } = addition(fake);
    await assert.rejects(new UsbCharger(fake, 20).addMemory(before, after, memory), (e: WriteError) => e instanceof WriteError && e.maybeChanged === (n === listOrder));
    assert.deepEqual(fake.bak.slice(ORDER_OFFSET, ORDER_OFFSET + 66), n === listOrder ? after : before);
  }
});

/** The synthetic charger after a fourth memory was added and memory 1 deleted with the charger's own menu. */
async function withGap(): Promise<FakeCharger> {
  const fake = new FakeCharger();
  const { before, after, memory } = addition(fake);
  await new UsbCharger(fake).addMemory(before, after, memory);
  fake.bak.set([3, 0, 3, 0, 2, 0xff], ORDER_OFFSET);
  fake.writes = [];
  return fake;
}

test('USB gaps: a charger with a deleted memory is read, and only the listed slots', async () => {
  const fake = await withGap();
  const s = await new UsbCharger(fake).pull();
  assert.deepEqual(fake.writes, [[0x8001, 0], [0x8001, 2], [0x8001, 3], [0x8001, 2]]);
  assert.equal(s.memories.length, 4);
  assert.equal(s.memories[1], null);
  const bak = snapshotToBak(s);
  assert.deepEqual(bak.order, [3, 0, 2]);
  assert.deepEqual(listRecords(bak).map((r) => [r.slot, r.name]), [[0, 'LiPo'], [2, 'LiFe'], [3, 'USB_TEST']]);
  const text = exportSnapshot(s, '0.0.0', 'x');
  assert.match(text, /"formatVersion": 2/);
  assert.deepEqual(importSnapshot(text), s);
  const d = JSON.parse(text);
  assert.throws(() => importSnapshot(JSON.stringify({ ...d, memories: [d.memories[0], null, null, d.memories[3]] })), /does not match/);
});

test('USB gaps: a memory can be written behind a gap, but not in it', async () => {
  const fake = await withGap();
  const usb = new UsbCharger(fake);
  const old = (await usb.pull()).memories[3]!;
  const next = Uint8Array.from(old);
  next[0x28]! ^= 1;
  await usb.writeMemory(3, old, next);
  assert.deepEqual((await usb.pull()).memories[3], next);
  const freed = fake.bak.slice(RECORDS_OFFSET + RECORD_SIZE, RECORDS_OFFSET + RECORD_SIZE + MEMORY_BYTES);
  await assert.rejects(usb.writeMemory(1, freed, next), /has no memory 1/);
});

test('USB delete: the list ends up as the charger itself leaves it, and it can be undone', async () => {
  // The list of a DX8 before and after its own menu deleted slot 21.
  const hex = (t: string) => Uint8Array.from(Buffer.from(t.padEnd(132, 'f'), 'hex'));
  const dx8 = hex('17000a11120d0e101415160f13000b0c010203040506070809');
  assert.deepEqual(listWith(dx8, [...dx8.slice(2, 25)].filter((s) => s !== 21)), hex('16000a11120d0e1014160f13000b0c010203040506070809'));

  const fake = new FakeCharger();
  const whole = Uint8Array.from(fake.bak);
  const before = fake.bak.slice(ORDER_OFFSET, ORDER_OFFSET + 66);
  const memory = fake.bak.slice(RECORDS_OFFSET + RECORD_SIZE, RECORDS_OFFSET + RECORD_SIZE + MEMORY_BYTES);
  const after = listWith(before, [0, 2]);
  const usb = new UsbCharger(fake);
  fake.selected = 1;
  await usb.deleteMemory(before, after, memory);
  assert.deepEqual([...fake.bak.slice(ORDER_OFFSET, ORDER_OFFSET + 6)], [2, 0, 0, 2, 0xff, 0xff]);
  assert.equal(fake.selected, 0, 'the deleted memory must not stay selected');
  assert.ok(fake.writes.every(([address]) => address < 0x8c00), 'no memory is written');
  await usb.addMemory(after, listWith(after, [1, 0, 2]), memory);
  assert.deepEqual(fake.bak, whole);
});

test('USB delete: built-in or changed memories, and wrong lists, are refused', async () => {
  const fake = new FakeCharger();
  const whole = Uint8Array.from(fake.bak);
  const list = fake.bak.slice(ORDER_OFFSET, ORDER_OFFSET + 66);
  const at = (slot: number) => fake.bak.slice(RECORDS_OFFSET + slot * RECORD_SIZE, RECORDS_OFFSET + slot * RECORD_SIZE + MEMORY_BYTES);
  const usb = new UsbCharger(fake);
  await assert.rejects(usb.deleteMemory(list, listWith(list, [1, 2]), at(0)), /Built-in/);
  await assert.rejects(usb.deleteMemory(list, listWith(list, [1, 2]), at(1)), /changed on the charger/); // says it is memory 1, but 0 goes
  await assert.rejects(usb.deleteMemory(list, listWith(list, [2]), at(1)), /more than one memory/);
  await assert.rejects(usb.deleteMemory(list, listWith(list, [2, 0]), at(1)), /more than one memory/);
  const other = at(1);
  other[0x28]! ^= 1;
  await assert.rejects(usb.deleteMemory(list, listWith(list, [0, 2]), other), /changed on the charger/);
  fake.input.set(0x137, 7);
  await assert.rejects(usb.deleteMemory(list, listWith(list, [0, 2]), at(1)), /in use/);
  assert.deepEqual(fake.bak, whole);
});

/** The setup as it is and with another fan temperature and CH-2 discharge power. */
function setup(fake: FakeCharger): { old: Uint8Array; next: Uint8Array; stored: () => Uint8Array } {
  const stored = () => fake.bak.slice(0x200, 0x2b4);
  const next = stored();
  next.set([430 & 0xff, 430 >> 8], 0x04);
  next[0x7e] = 37;
  return { old: stored(), next, stored };
}

test('USB setup: the block is replaced, everything else stays, and it can be undone', async () => {
  const fake = new FakeCharger();
  const before = Uint8Array.from(fake.bak);
  const { old, next } = setup(fake);
  const usb = new UsbCharger(fake);
  await usb.writeSystem(old, next);
  assert.deepEqual(fake.bak, Uint8Array.from(before, (v, i) => (i >= 0x200 && i < 0x2b4 ? next[i - 0x200]! : v)));
  assert.deepEqual(fake.writes.map(([a]) => a), [0x8400, 0x841c, 0x8438, 0x8454, 0x8003, 0x8004, 0x8003]);
  assert.deepEqual(fake.writes[5], [0x8004, 3]);
  assert.equal(fake.unlocked, false);
  await usb.writeSystem(next, old, true);
  assert.deepEqual(fake.bak, before);
});

test('USB setup: refused before anything is written', async () => {
  const refused = async (change: (f: FakeCharger, a: ReturnType<typeof setup>) => void, message: RegExp) => {
    const fake = new FakeCharger();
    const a = setup(fake);
    change(fake, a);
    const before = Uint8Array.from(fake.bak);
    await assert.rejects(new UsbCharger(fake).writeSystem(a.old, a.next), (e: Error) => message.test(e.message) && !(e instanceof WriteError));
    assert.deepEqual(fake.bak, before);
    assert.deepEqual(fake.writes, []);
  };
  await refused((f) => f.input.set(0x137, 7), /Channel 1 is in use/);
  await refused((f) => f.input.set(0x204, 100), /Channel 2 is in use/);
  await refused((f) => { f.bak[0x2a0]! ^= 1; }, /changed on the charger/);
  await refused((f) => f.input.set(7, 1110), /not supported/);
  await refused((f) => f.input.set(0, 0xa5), /not supported/);
  await refused((f) => f.input.set(9, 0xb8), /not supported/);
  await refused((_, a) => { a.next[0xa0]! ^= 1; }, /not known settings/);
  await refused((_, a) => { a.next.set([900 & 0xff, 900 >> 8], 0x04); }, /Fan on temperature: must be between/);
  await refused((_, a) => { a.next[0x28] = 2; }, /Language: not one of|Language: must be/);
  await refused((_, a) => { a.next = a.next.slice(2); }, /another size/);
});

test('USB setup: a value from the charger outside the limits can be put back', async () => {
  const fake = new FakeCharger();
  fake.bak[0x20e] = 40; // brightness, above the assumed top of 32
  const old = fake.bak.slice(0x200, 0x2b4);
  const next = Uint8Array.from(old);
  next[0x0e] = 20;
  const usb = new UsbCharger(fake);
  await usb.writeSystem(old, next);
  await assert.rejects(usb.writeSystem(next, old), /Brightness/);
  await usb.writeSystem(next, old, true);
  assert.deepEqual(fake.bak.slice(0x200, 0x2b4), old);
});

test('USB setup: an ignored order or a wrong result leaves the old setup, or says that it may not', async () => {
  for (const [onSystem, message, maybeChanged] of [
    [['ignore'], /did not store the new setup/, false],
    [['damage'], /old setup was put back/, false],
    [['damage', 'ignore'], /another setup/, true],
  ] as const) {
    const fake = new FakeCharger();
    fake.onSystem = [...onSystem];
    const { old, next, stored } = setup(fake);
    await assert.rejects(new UsbCharger(fake).writeSystem(old, next), (e: WriteError) => message.test(e.message) && e.maybeChanged === maybeChanged && (e.found !== null) === maybeChanged);
    if (maybeChanged) assert.notDeepEqual(stored(), old);
    else assert.deepEqual(stored(), old);
    assert.equal(fake.unlocked, false);
  }
});

test('USB setup: a connection lost at every step says whether the setup may have changed', async () => {
  // The same with a good order and with a damaged one, which adds the steps that put the old block back.
  for (const onSystem of [[], ['damage']] as const) {
    const whole = new FakeCharger();
    whole.onSystem = [...onSystem];
    const a = setup(whole);
    await new UsbCharger(whole).writeSystem(a.old, a.next).catch(() => {});
    for (let n = 1; n <= whole.requests; n++) {
      const fake = new FakeCharger();
      fake.onSystem = [...onSystem];
      fake.lostAt = n;
      const { old, next, stored } = setup(fake);
      const usb = new UsbCharger(fake, 5);
      await assert.rejects(usb.writeSystem(old, next), (e: Error) => {
        // Whenever the charger no longer holds the old setup, the error must say so.
        if (String(stored()) !== String(old)) assert.ok(e instanceof WriteError && e.maybeChanged, `request ${n}`);
        // When the loss hits while the old block is put back, the first fault is the one reported.
        return /did not answer/.test(e.message) || (onSystem.length > 0 && /another setup/.test(e.message));
      });
      assert.equal(usb.usable, false);
    }
  }
});

/** A DX12 with both channels charging. */
function charging(): FakeCharger {
  const fake = fakeDx12();
  for (const at of [0x100, 0x200]) { fake.input.set(at + 4, 49); fake.input.set(at + 7, 11); fake.input.set(at + 55, 7); }
  return fake;
}
const stops = (f: FakeCharger) => f.writes.filter(([a]) => a === 0x8004);

test('USB stop: only the chosen channel stops, its results stay until they are cleared', async () => {
  const fake = charging();
  const stored = Uint8Array.from(fake.bak);
  const usb = new UsbCharger(fake);
  const c = await usb.stopChannel(2);
  assert.deepEqual([c.run, c.currentA, c.capacityMAh], [1, 0, 11]);
  assert.deepEqual(fake.writes, [[0x8002, 1], [0x8003, 0x55aa], [0x8004, 0], [0x8003, 0], [0x8002, 0]]);
  assert.equal((await usb.channel(1)).currentA, 0.49);
  await usb.stopChannel(2); // a second click must not clear the results
  assert.equal(stops(fake).length, 1);
  const cleared = await usb.clearChannel(2);
  assert.deepEqual([cleared.run, cleared.capacityMAh], [0, 0]);
  await usb.clearChannel(2);
  await usb.stopChannel(2);
  assert.equal(stops(fake).length, 2);
  assert.deepEqual(fake.bak, stored);
  assert.equal(fake.unlocked, false);
});

test('USB stop: both channels right after each other, and one that is just starting', async () => {
  const fake = charging();
  const usb = new UsbCharger(fake);
  await Promise.all([usb.stopChannel(1), usb.stopChannel(2)]);
  assert.deepEqual([(await usb.channel(1)).run, (await usb.channel(2)).run], [1, 1]);
  await usb.stopChannel(1, true);
  assert.equal((await usb.channel(1)).run, 0);
});

test('USB stop: refused for a running channel to clear, another model or firmware, and an unknown channel', async () => {
  const refused = async (change: (f: FakeCharger) => void, work: (u: UsbCharger) => Promise<unknown>, message: RegExp) => {
    const fake = charging();
    change(fake);
    await assert.rejects(work(new UsbCharger(fake)), message);
    assert.deepEqual(fake.writes, []);
  };
  await refused(() => {}, (u) => u.clearChannel(1), /is running/);
  await refused((f) => f.input.set(0, 0xa6), (u) => u.stopChannel(1), /not supported/);
  await refused((f) => f.input.set(7, 1110), (u) => u.stopChannel(1), /not supported/);
  await refused(() => {}, (u) => u.stopChannel(3), /no channel 3/);
});

test('USB stop: an ignored order or a lost connection is never taken for a stop', async () => {
  const fake = charging();
  fake.onStop = 'ignore';
  await assert.rejects(new UsbCharger(fake, 1500, 5).stopChannel(1), /Channel 1 still runs/);
  assert.equal(fake.unlocked, false);
  const whole = charging();
  await new UsbCharger(whole).stopChannel(1);
  for (let n = 1; n < whole.requests; n++) { // the last request only puts the selection back
    const lost = charging();
    lost.lostAt = n;
    await assert.rejects(new UsbCharger(lost, 5, 5).stopChannel(1), /did not answer/, `request ${n}`);
  }
});

test('USB stop: a start that goes on despite the order is not taken for a stop', async () => {
  const fake = charging();
  fake.onStop = 'ignore';
  for (const [offset, value] of [[4, 0], [55, 1]]) fake.input.set(0x100 + offset!, value!); // starting: status 1, no current yet
  setTimeout(() => { fake.input.set(0x104, 49); fake.input.set(0x137, 7); }, 10);
  await assert.rejects(new UsbCharger(fake, 1500, 100).stopChannel(1, true), /Channel 1 still runs/);
});

test('Live: status 1 means starting, stopped or neither, depending on what came before', () => {
  const at = (run: number, currentA = 0): ChannelStatus => ({ run, error: 0, inputV: 0, outputV: 0, currentA, capacityMAh: 0, internalC: 0, externalC: 0, cellsMV: [] });
  const play = (steps: [ms: number, c: ChannelStatus][]) => {
    let seen: Seen | null = null;
    return steps.map(([ms, c]) => { seen = follow(seen, c, ms); return stateText(seen, c) + (canClear(seen, ms) ? '+clear' : ''); });
  };
  assert.deepEqual(play([[0, at(0)], [1000, at(1)], [2000, at(7)], [3000, at(7, 0.49)], [4000, at(1)], [5000, at(1)], [6000, at(0)]]),
    ['Ready', 'Starting', 'Charging', 'Charging', 'Stopped+clear', 'Stopped+clear', 'Ready']);
  assert.deepEqual(play([[0, at(13, -0.5)], [1000, at(1)]]), ['Discharging', 'Stopped+clear']);
  assert.deepEqual(play([[0, at(1)], [3000, at(1)], [6000, at(1)]]), ['Not running', 'Not running', 'Not running+clear']);
  assert.deepEqual(play([[0, at(7, 1)], [60000, at(1)]]), ['Charging', 'Not running']); // not looked at for a minute
  assert.deepEqual(play([[0, at(0)], [1000, at(1)], [4000, at(1)], [7000, at(1)]]), ['Ready', 'Starting', 'Starting', 'Not running']);
  assert.deepEqual(play([[0, at(0, 1)], [1000, at(1, 1)], [2000, at(22)]]), ['Charging', 'Charging', 'Status 22']);
});

test('USB: firmware as the charger shows it', () => {
  assert.equal(firmwareText(1109), '1.19');
  assert.equal(firmwareText(2108), '2.18');
});

/** The list of the synthetic charger, and the same memories in another order. */
function move(fake: FakeCharger): { before: Uint8Array; after: Uint8Array; stored: () => Uint8Array } {
  const stored = () => fake.bak.slice(ORDER_OFFSET, ORDER_OFFSET + 66);
  return { before: stored(), after: listWith(stored(), [2, 1, 0]), stored };
}

test('USB move: only the list changes, and it can be undone', async () => {
  const fake = new FakeCharger();
  const whole = Uint8Array.from(fake.bak);
  const { before, after } = move(fake);
  const expected = Uint8Array.from(whole);
  expected.set(after, ORDER_OFFSET);
  const usb = new UsbCharger(fake);
  await usb.writeOrder(before, after);
  assert.deepEqual(fake.bak, expected);
  assert.deepEqual(fake.writes.map(([a]) => a), [0x8800, 0x881c, 0x8003, 0x8004, 0x8003]);
  assert.deepEqual(fake.writes[3], [0x8004, 4]);
  assert.equal(fake.unlocked, false);
  assert.deepEqual(snapshotToBak(await usb.pull()).order, [2, 1, 0]);
  await usb.writeOrder(after, before);
  assert.deepEqual(fake.bak, whole);
});

test('USB move: a list with a gap keeps its slots', async () => {
  const fake = await withGap();
  const before = fake.bak.slice(ORDER_OFFSET, ORDER_OFFSET + 66);
  const usb = new UsbCharger(fake);
  await usb.writeOrder(before, listWith(before, [2, 3, 0]));
  assert.deepEqual(snapshotToBak(await usb.pull()).order, [2, 3, 0]);
});

test('USB move: refused before anything is written', async () => {
  const refused = async (change: (f: FakeCharger, a: ReturnType<typeof move>) => void, message: RegExp) => {
    const fake = new FakeCharger();
    const a = move(fake);
    change(fake, a);
    const stored = Uint8Array.from(fake.bak);
    await assert.rejects(new UsbCharger(fake).writeOrder(a.before, a.after), (e: Error) => message.test(e.message) && !(e instanceof WriteError));
    assert.deepEqual(fake.bak, stored);
    assert.deepEqual(fake.writes, []);
  };
  await refused((f) => { f.bak.set([0, 1], ORDER_OFFSET + 2); }, /list was changed/);
  await refused((f) => f.input.set(0x137, 7), /Channel 1 is in use/);
  await refused((f) => f.input.set(0x204, 100), /Channel 2 is in use/);
  await refused((f) => f.input.set(7, 1110), /not supported/);
  await refused((_, a) => { a.after = listWith(a.before, [2, 1]); }, /more than the order/);
  await refused((_, a) => { a.after = listWith(a.before, [2, 1, 3]); }, /more than the order/);
  await refused((_, a) => { a.after[60] = 1; }, /more than the order/);
  await refused((_, a) => { a.after[3] = a.after[2]!; }, /damaged/);
});

test('USB move: an ignored order or a wrong result leaves the old list, or says that it may not', async () => {
  for (const [onList, message, maybeChanged] of [
    [['ignore'], /did not store the new list/, false],
    [['damage'], /old list was put back/, false],
    [['damage', 'ignore'], /another list/, true],
  ] as const) {
    const fake = new FakeCharger();
    fake.onList = [...onList];
    const { before, after, stored } = move(fake);
    await assert.rejects(new UsbCharger(fake).writeOrder(before, after), (e: WriteError) => message.test(e.message) && e.maybeChanged === maybeChanged);
    assert.equal(String(stored()) === String(before), !maybeChanged);
    assert.equal(fake.unlocked, false);
  }
});

test('USB move: a connection lost at every step says whether the list may have changed', async () => {
  for (const onList of [[], ['damage']] as const) {
    const whole = new FakeCharger();
    whole.onList = [...onList];
    const a = move(whole);
    await new UsbCharger(whole).writeOrder(a.before, a.after).catch(() => {});
    for (let n = 1; n <= whole.requests; n++) {
      const fake = new FakeCharger();
      fake.onList = [...onList];
      fake.lostAt = n;
      const { before, after, stored } = move(fake);
      const usb = new UsbCharger(fake, 5);
      await assert.rejects(usb.writeOrder(before, after), (e: Error) => {
        if (String(stored()) !== String(before)) assert.ok(e instanceof WriteError && e.maybeChanged, `request ${n}`);
        return /did not answer/.test(e.message) || (onList.length > 0 && /another list/.test(e.message));
      });
      assert.equal(usb.usable, false);
    }
  }
});
