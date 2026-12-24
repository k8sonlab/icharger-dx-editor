import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ORDER_OFFSET, RECORDS_OFFSET, RECORD_SIZE, getField, listRecords } from '../src/core/bak.ts';
import { CHARGERS } from '../src/core/chargers.ts';
import { canClear, controlText, errorText, follow, isKnownStatus, stateText, type Seen } from '../src/core/live.ts';
import { FIELD_BY_KEY, fieldFor } from '../src/core/fields.ts';
import { isKnownCharger } from '../src/core/review.ts';
import { getSystem } from '../src/core/system.ts';
import { ChannelInUseError, MEMORY_BYTES, UsbCharger, WriteError, canWrite, exportSnapshot, firmwareText, importSnapshot, listWith, snapshotToBak, startNumberProblem, StartError, type ChannelStatus, type HidLink, type ModifyRequest, type StartRequest } from '../src/core/usb.ts';
import { FakeCharger } from './fake-charger.ts';
import { syntheticSetupBak } from './helpers.ts';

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

test('USB: a pull asks again after a missed answer', async () => {
  const clean = new FakeCharger();
  const expected = await new UsbCharger(clean, 20).pull();
  for (let n = 1; n <= clean.requests; n++) {
    const fake = new FakeCharger();
    fake.dropped = [n];
    assert.deepEqual(await new UsbCharger(fake, 20).pull(), expected, `request ${n} unanswered`);
    assert.equal(fake.selected, 2);
    assert.ok(fake.writes.every(([address]) => address === 0x8001));
  }
});

test('USB: odd and missing answers are logged, without the serial number', async () => {
  const fake = new FakeCharger();
  for (let r = 1; r <= 6; r++) fake.input.set(r, 0x5a5a);
  const usb = new UsbCharger(fake, 20);
  const log: string[] = [];
  usb.log = (text) => log.push(text);
  await usb.info();
  await usb.channel(1);
  await usb.channel(1);
  fake.dropped = [fake.requests + 1];
  await assert.rejects(usb.channel(1), /did not answer/);
  await usb.recover();
  assert.deepEqual(log.filter((l) => l.startsWith('CH-1')), ['CH-1 status 0, control 0, error 0, 0 cells (0 A, 0 V)']);
  assert.ok(log.includes('No answer in 20 ms: read input 0x0100 x30'));
  assert.ok(log.includes('The charger answers again'));
  assert.ok(!/5a ?5a|23130/i.test(log.join('\n')));
});

test('USB: a request that cannot be sent counts as a missed answer', async () => {
  const fake = new FakeCharger();
  const usb = new UsbCharger(fake, 20);
  await usb.info();
  fake.send = () => Promise.reject(new Error('Failed to write the report'));
  await assert.rejects(usb.channel(1), /could not be sent/);
  assert.equal(usb.usable, false);
});

test('USB: Stop pressed while a pull waits out a missed answer still gets through', async () => {
  const fake = new FakeCharger();
  fake.dropped = [8];
  const usb = new UsbCharger(fake, 1200, 10); // recovering takes longer than a stop used to wait
  const pull = assert.rejects(usb.pull(), /did not answer/);
  assert.equal((await usb.stopChannel(1)).run, 0);
  await pull;
  assert.equal(usb.usable, true);
});

test('USB: Stop pressed during the last try of a read still gets through', async () => {
  const fake = new FakeCharger();
  fake.dropped = [8, 10, 12]; // the read, and both times it is sent again
  const usb = new UsbCharger(fake, 30, 10);
  const send = fake.send.bind(fake);
  let stop: Promise<ChannelStatus> | undefined;
  fake.send = (q) => {
    const sent = send(q);
    if (fake.requests === 12) stop = usb.stopChannel(1);
    return sent;
  };
  await assert.rejects(usb.pull(), /did not answer/);
  assert.equal((await stop!).run, 0);
  assert.equal(fake.writes.filter(([address]) => address === 0x8001).length, 0); // nothing selected while the Stop waited
});

test('USB: the log shows no memory contents of a write', async () => {
  const fake = new FakeCharger();
  const { old, next } = edit(fake);
  const usb = new UsbCharger(fake, 20);
  const log: string[] = [];
  usb.log = (text) => log.push(text);
  fake.silentAfter = 2; // the first block of the memory gets no answer
  await assert.rejects(usb.writeMemory(1, old, next));
  assert.ok(log.some((l) => /write 0x8c00 x28$/.test(l)), log.join('\n'));
});

test('USB: a pull gives up on a charger that stays silent', async () => {
  const fake = new FakeCharger();
  fake.lostAt = 5;
  const usb = new UsbCharger(fake, 20);
  await assert.rejects(usb.pull(), /did not answer/);
  assert.equal(usb.usable, false);
});

test('USB: live values go on after a missed answer, but only with the same model', async () => {
  const fake = new FakeCharger();
  const usb = new UsbCharger(fake, 20);
  await usb.info();
  fake.silent = true;
  await assert.rejects(usb.channel(1), /did not answer/);
  assert.equal(await usb.recover(), false);
  assert.equal(usb.usable, false);
  fake.silent = false;
  assert.equal(await usb.recover(), true);
  assert.equal((await usb.channel(1)).run, 0);
  fake.silent = true;
  await assert.rejects(usb.channel(1), /did not answer/);
  fake.silent = false;
  fake.input.set(0, 0xa7);
  assert.equal(await usb.recover(), false);
  await assert.rejects(usb.channel(1), /did not answer/);
});

test('USB: a program that ended by itself is not stopped again, and cleared in one or two steps', async () => {
  for (const steps of [1, 2]) {
    const { fake, usb, start } = await startable(() => {}, 60);
    const running = start();
    while (!fake.started.length) await new Promise((r) => setTimeout(r, 1));
    fake.input.set(0x237, 40); fake.input.set(0x204, 0); fake.input.set(0x207, 12);
    assert.equal((await running).run, 40);
    const orders = () => fake.writes.filter(([a]) => a === 0x8004).length;
    assert.equal((await usb.stopChannel(2)).capacityMAh, 12);
    assert.equal(orders(), 1); // only the start
    fake.closesTo = steps === 1 ? 0 : 1;
    assert.equal((await usb.clearChannel(2)).run, 0);
    assert.equal(orders(), 1 + steps);
  }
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
  assert.deepEqual(c, { run: 13, error: 0, inputV: 11.292, outputV: 12.281, currentA: -7.26, capacityMAh: -9, internalC: 29.4, externalC: 0, cellsMV: [4095, 4093, 4093], question: 0, timeS: 0, powerW: 0, cellsMOhm: [0, 0, 0], packMOhm: 0, lineMOhm: 0, balancing: false, cellsBalancing: [false, false, false], cycles: 0, control: 0 });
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
  await refused((f) => f.input.set(0, 0xa5), (u) => u.stopChannel(1), /not supported/);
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

/** A DX12 with a 1S battery on both channels, and slot 2 (which is also at position 2) as the memory to start. */
async function startable(change: (f: FakeCharger) => void = () => {}, ms = 10, trial = true) {
  const fake = fakeDx12();
  for (const at of [0x100, 0x200]) fake.input.set(at + 6, 3900);
  const usb = new UsbCharger(fake, 200, ms);
  usb.trial = trial;
  const s = await usb.pull();
  fake.writes.length = 0;
  change(fake);
  const start = (over: Partial<StartRequest> = {}) => usb.startChannel({ channel: 2, slot: 2, program: 'charge', list: s.order, memory: s.memories[2]!, limits: { chargeA: 0.5, dischargeA: 0, maxV: 4.4 }, ...over });
  return { fake, usb, s, start };
}

test('USB start: selects program, memory and channel, reads them back, then gives the order', async () => {
  const { fake, usb, start } = await startable(() => {}, 10, false);
  const c = await start();
  assert.deepEqual([c.run, c.currentA], [7, 0.45]);
  assert.deepEqual(fake.started, ['0,2,1']);
  assert.deepEqual(fake.writes, [[0x8001, 2], [0x8000, 0], [0x8001, 2], [0x8002, 1], [0x8003, 0x55aa], [0x8004, 1], [0x8003, 0]]);
  assert.equal((await usb.channel(1)).run, 0);
  fake.startCurrent = -45;
  await start({ channel: 1, program: 'discharge', limits: { chargeA: 0, dischargeA: 0.5, maxV: 4.4 } });
  assert.equal(fake.started[1], '2,2,0'); // while channel 2 runs
});

test('USB start: a DX12 goes by the slot, wherever the memory is in the list; an old error code does not matter', async () => {
  const { fake, s, start } = await startable((f) => f.input.set(0x238, 1280));
  assert.equal(s.order[2 + 1], 0); // slot 0 is at position 1
  await start({ slot: 0, memory: s.memories[0]! });
  assert.deepEqual(fake.started, ['0,0,1']);
});

test('USB: memories are read while a channel runs, only where that is allowed, and the channel is stopped if disturbed', async () => {
  const busy = () => { const f = charging(); f.input.set(0x237, 0); f.input.set(0x204, 0); return f; };
  const fake = busy();
  fake.input.set(7, 1110); // a firmware that was not tried
  await assert.rejects(new UsbCharger(fake).pull(() => {}, true), ChannelInUseError);
  fake.input.set(7, 1109);
  assert.deepEqual(fake.writes, []);
  const usb = new UsbCharger(fake);
  usb.trial = true;
  await assert.rejects(usb.pull(), ChannelInUseError); // not unless it was asked for
  const s = await usb.pull(() => {}, true);
  assert.equal(s.memories.length, 3);
  assert.ok((fake.writes as unknown as [number, ...unknown[]][]).every(([a]) => a === 0x8001));
  assert.equal((await usb.channel(1)).currentA, 0.49);

  for (const current of [200, 0x10000 - 49]) {
    const upset = busy();
    const u = new UsbCharger(upset);
    u.trial = true;
    await assert.rejects(u.pull((done) => { if (done === 1) upset.input.set(0x104, current); }, true), /CH-1 changed .* CH-1 was stopped/);
    assert.equal((await u.channel(1)).currentA, 0);
  }

  const stopped = busy();
  const u = new UsbCharger(stopped, 1500, 50);
  u.trial = true;
  const stops: Promise<ChannelStatus>[] = [];
  await assert.rejects(u.pull((done) => { if (done === 1) stops.push(u.stopChannel(1)); }, true), /Stop was pressed/);
  assert.equal((await stops[0]!).currentA, 0);
});

test('USB: a question of the charger is answered, only the one that was shown, and Yes never unasked', async () => {
  const { fake, usb, start } = await startable((f) => { f.onStart = 'ask'; f.input.set(0x139, 28672); });
  const running = start(); // waits for the answer longer than it would wait for a start
  while (!(await usb.channel(2)).question) await new Promise((r) => setTimeout(r, 1));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal((await usb.channel(1)).question, 0); // the register holds other values without a question
  await assert.rejects(usb.answerQuestion(1, 18, true), /no longer asks/);
  assert.equal((await usb.answerQuestion(2, 18, true)).currentA, 0.45);
  assert.equal((await running).currentA, 0.45);
  await assert.rejects(usb.answerQuestion(2, 18, true), /no longer asks/);
  fake.ask(1, 19);
  await assert.rejects(usb.answerQuestion(1, 18, true), /no longer asks/);
  await assert.rejects(new UsbCharger(fake).answerQuestion(2, 0, true), /no longer asks/);
  fake.ask(1);
  assert.equal((await usb.answerQuestion(1, 18, false)).run, 1);
  assert.deepEqual(fake.writes.filter(([a]) => a === 0x8004).map(([, v]) => v), [1, 8, 9]);
  fake.ask(2, 0x7000); // the number follows a moment later
  assert.equal((await usb.channel(2)).question, 0);
  fake.ask(2, 0x7012); // as channel 2 of a DX8 asks question 18
  assert.equal((await usb.channel(2)).question, 18);
  assert.equal((await usb.answerQuestion(2, 18, true)).question, 0);
  fake.ask(2, 0x7001, 12); // as it asks question 1, about regenerative discharge
  assert.equal((await usb.answerQuestion(2, 1, true)).question, 0);
  fake.ask(1, 0x0100, 12); // seen on channel 1 without a question
  assert.equal((await usb.channel(1)).question, 0);
  fake.ask(1);
  fake.input.set(0, 0xa5);
  usb.trial = false;
  await assert.rejects(usb.answerQuestion(1, 18, true), /not supported/);
});

test('USB start and stop: a DX8 too, without the trial switch', async () => {
  const { fake, usb, start } = await startable((f) => f.input.set(0, 0xa6), 10, false);
  await start();
  await usb.stopChannel(2);
  await usb.clearChannel(2);
  assert.deepEqual([fake.started, (await usb.channel(2)).run], [['0,2,1'], 0]);
});

test('USB start: a run counter that went up does not matter, any other difference does', async () => {
  const at = RECORDS_OFFSET + 2 * RECORD_SIZE;
  const counted = await startable((f) => { f.bak[at + 0x3b]!++; });
  await counted.start();
  assert.equal(counted.fake.started.length, 1);
  const refused = async (change: (f: FakeCharger) => void, message: RegExp, over: Partial<StartRequest> = {}, trial = true) => {
    const { fake, usb, start } = await startable(change);
    usb.trial = trial;
    await assert.rejects(start(over), (e: Error) => message.test(e.message) && !(e instanceof StartError));
    assert.deepEqual(fake.started, []);
    assert.ok(fake.writes.every(([a]) => a !== 0x8004));
  };
  await refused((f) => { f.bak[at + 0x30]! ^= 1; }, /was changed on the charger/);
  await refused((f) => { f.bak[ORDER_OFFSET + 2] = 0; f.bak[ORDER_OFFSET + 3] = 1; }, /list was changed/);
  await refused((f) => f.input.set(0x237, 1), /Channel 2 is not ready/);
  await refused((f) => { f.ignoreSelect = true; f.selected = 0; }, /did not select/);
  assert.match(startNumberProblem(0xa5, 0, 1)!, /slot 0 but at position 1/); // a model where it is not known
  assert.equal(startNumberProblem(0xa5, 2, 2), null);
  await refused((f) => f.input.set(0, 0xa5), /not supported/, {}, false);
  await refused((f) => f.input.set(7, 1110), /not supported/);
});

test('USB start: a wrong direction, too much current, an error or no start ends in a stop', async () => {
  const fails = async (change: (f: FakeCharger) => void, message: RegExp, stopped = true) => {
    const { fake, usb, start } = await startable(change);
    await assert.rejects(start(), (e: Error) => e instanceof StartError && message.test(e.message) && e.stopped === stopped);
    assert.equal(fake.unlocked, false);
    if (stopped) assert.equal((await usb.channel(2)).currentA, 0);
  };
  await fails((f) => { f.startCurrent = -45; }, /discharges instead/);
  await fails((f) => { f.startCurrent = 90; }, /charge current is 0.90 A/);
  await fails((f) => { f.onStart = 'ignore'; }, /did not start/);
  await fails((f) => { f.startCurrent = 90; f.onStop = 'ignore'; }, /charge current/, false);
});

test('USB start: a lost connection says whether something may be running', async () => {
  const whole = await startable();
  const before = whole.fake.requests;
  await whole.start();
  const order = 200; // more requests than a start needs
  let ordered = 0;
  for (let n = 1; n < order; n++) {
    const { fake, start } = await startable((f) => { f.lostAt = before + n; });
    const e = await start().then(() => null, (x: Error) => x);
    if (!e) break; // lost only after the start was watched to its end
    assert.equal(e instanceof StartError, fake.writes.some(([a, v]) => a === 0x8003 && v === 0x55aa) && fake.writes.some(([a]) => a === 0x8004), `request ${n}`);
    if (e instanceof StartError) { ordered++; assert.equal(e.stopped, false); }
  }
  assert.ok(ordered > 0);
});

test('USB start: Stop works while a start is watched, also before the charge shows', async () => {
  const { fake, usb, start } = await startable(() => {}, 60);
  const running = start();
  while (!fake.started.length) await new Promise((r) => setTimeout(r, 1));
  await usb.stopChannel(2, true);
  const c = await running; // not an error
  assert.equal(c.currentA, 0);
  // The charge begins only after the stop: it is stopped again.
  const late = await startable(() => {}, 60);
  late.fake.input.set(0x237, 1);
  setTimeout(() => { late.fake.input.set(0x237, 7); late.fake.input.set(0x204, 45); }, 20);
  assert.equal((await late.usb.stopChannel(2, true)).currentA, 0);
  assert.equal(stops(late.fake).length, 2);
});

test('USB start: Stop keeps the results when the charger takes a moment, also while the start is watched', async () => {
  const { fake, usb, start } = await startable((f) => { f.stopMs = 30; f.input.set(0x207, 3); }, 100);
  const running = start();
  while (fake.input.get(0x237) !== 7) await new Promise((r) => setTimeout(r, 1));
  const c = await usb.stopChannel(2, true);
  await running;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(stops(fake).filter(([, v]) => v === 0).length, 1);
  assert.deepEqual([c.run, (await usb.channel(2)).capacityMAh], [1, 3]);
});

test('USB stop: a start that goes on despite the order is not taken for a stop', async () => {
  const fake = charging();
  fake.onStop = 'ignore';
  for (const [offset, value] of [[4, 0], [55, 1]]) fake.input.set(0x100 + offset!, value!); // starting: status 1, no current yet
  setTimeout(() => { fake.input.set(0x104, 49); fake.input.set(0x137, 7); }, 10);
  await assert.rejects(new UsbCharger(fake, 1500, 100).stopChannel(1, true), /Channel 1 still runs/);
});

test('USB: time, power and resistances of a channel', async () => {
  const fake = fakeDx12();
  // As read from a DX12 that discharged a 1S LiPo at 0.5 A for 75 s.
  for (const [r, v] of [[0, 9464], [1, 1], [2, 65349], [3, 65535], [4, 65486], [6, 3757], [7, 65526], [8, 65535], [52, 1744], [55, 13]]) fake.input.set(0x100 + r!, v!);
  const c = await new UsbCharger(fake).channel(1);
  assert.deepEqual([c.timeS, c.powerW, c.currentA, c.capacityMAh, c.lineMOhm, c.cellsMOhm], [75, -1.87, -0.5, -10, 174.4, []]);
  for (const [r, v] of [[11, 3901], [12, 3902], [35, 21], [36, 0x8000], [51, 44], [28, 0x0100], [53, 2]]) fake.input.set(0x100 + r!, v!);
  const two = await new UsbCharger(fake).channel(1);
  assert.deepEqual([two.cellsMV, two.cellsMOhm, two.packMOhm, two.balancing, two.cycles], [[3901, 3902], [2.1, 0], 4.4, true, 2]);
  assert.deepEqual(two.cellsBalancing, [false, false]); // register 28 holds cells 3 and 4
  fake.input.set(0x100 + 27, 0x0100);
  assert.deepEqual((await new UsbCharger(fake).channel(1)).cellsBalancing, [false, true]); // the high byte is the second cell
  assert.deepEqual([c.packMOhm, c.balancing, c.cycles], [0, false, 0]);
});

test('Live: status 1 means starting, stopped or neither, depending on what came before', () => {
  const at = (run: number, currentA = 0): ChannelStatus => ({ run, error: 0, inputV: 0, outputV: 0, currentA, capacityMAh: 0, internalC: 0, externalC: 0, cellsMV: [], question: 0, timeS: 0, powerW: 0, cellsMOhm: [], packMOhm: 0, lineMOhm: 0, balancing: false, cellsBalancing: [], cycles: 0, control: 0 });
  const play = (steps: [ms: number, c: ChannelStatus][]) => {
    let seen: Seen | null = null;
    return steps.map(([ms, c]) => { seen = follow(seen, c, ms); return stateText(seen, c) + (canClear(seen, ms) ? '+clear' : ''); });
  };
  assert.deepEqual(play([[0, at(0)], [1000, at(1)], [2000, at(7)], [3000, at(7, 0.49)], [4000, at(1)], [5000, at(1)], [6000, at(0)]]),
    ['Ready', 'Starting', 'Charging', 'Charging', 'Stopped+clear', 'Stopped+clear', 'Ready']);
  assert.deepEqual(play([[0, at(0)], [500, at(1)], [900, at(2)], [1000, at(5)], [1500, at(41)], [3000, at(0)]]), ['Ready', 'Starting', 'Starting', 'Starting', 'Error', 'Ready']);
  assert.deepEqual(play([[0, at(11)], [500, { ...at(11), question: 18 }], [900, at(12)], [1500, at(13, -0.2)], [3000, at(40)], [4000, at(1)], [5000, at(0)]]),
    ['Starting', 'Waiting for an answer', 'Starting', 'Discharging', 'Finished+clear', 'Stopped+clear', 'Ready']);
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

test('live: balance only is named, also while current flows', () => {
  const c = { run: 17, currentA: 0.1, question: 0 } as Parameters<typeof stateText>[1];
  for (const currentA of [0.1, 0, -0.1]) assert.equal(stateText({ state: 'running', since: 0, at: 0 }, { ...c, currentA }), 'Balancing only');
});

/** A 1S charge on CH-2 at 0.45 A, with a memory that allows 0.5 A. The charger reports that limit in 10 mA. */
async function chargingAt(limits = [50, 4200], change: (f: FakeCharger) => void = () => {}) {
  const { fake, usb, start } = await startable(() => {}, 10, false);
  await start();
  fake.limits = limits;
  fake.writes.length = 0;
  change(fake);
  const amps = (over: Partial<ModifyRequest> = {}) => usb.changeLimits({ channel: 2, program: 'charge', from: 0.5, to: 0.2, maxA: 0.5, fromMV: 4200, toMV: 4200, floorMV: 3000, ceilingMV: 3800, cells: 1, minV: 0, maxV: 4.4, ...over });
  return { fake, usb, amps };
}

test('USB amps: writes the new current with the voltage as read, gives order 2 and sees the current follow', async () => {
  const { fake, usb, amps } = await chargingAt();
  const r = await amps();
  assert.deepEqual([r.followed, r.status.currentA, r.status.run], [true, 0.2, 7]);
  assert.deepEqual(fake.limits, [20, 4200]);
  assert.deepEqual(fake.writes, [[0x8002, 1], [0x8005, 20], [0x8003, 0x55aa], [0x8004, 2], [0x8003, 0], [0x8002, 1]]);
  assert.equal((await usb.channel(1)).run, 0);
  assert.equal((await amps({ from: 0.2, to: 0.5 })).status.currentA, 0.5);
});

test('USB amps: a limit reported in mA, and a current that does not follow', async () => {
  const { fake, amps } = await chargingAt([500, 4200], (f) => { f.onModify = 'ignore'; });
  const r = await amps();
  assert.deepEqual([r.followed, r.status.currentA], [false, 0.45]);
  assert.deepEqual(fake.limits, [200, 4200]);
});

test('USB amps: nothing is changed unless the charger reports the limits that are expected', async () => {
  for (const limits of [[0, 0], [45, 4200], [50, 4100]]) {
    const { fake, amps } = await chargingAt(limits);
    await assert.rejects(amps(), /not understood/);
    assert.deepEqual(fake.limits, limits);
    assert.deepEqual(fake.writes, [[0x8002, 1], [0x8002, 1]]); // the selection, and putting it back
  }
});

test('USB amps: refused above the memory, without a charge, or for another firmware', async () => {
  const refused = async (change: (f: FakeCharger) => void, over: Partial<ModifyRequest>, message: RegExp) => {
    const { fake, amps } = await chargingAt([50, 4200], change);
    await assert.rejects(amps(over), message);
    assert.deepEqual(fake.writes, []);
  };
  await refused(() => {}, { to: 0.6 }, /from 0.05 to 0.5 A/);
  await refused(() => {}, { to: 0 }, /from 0.05/);
  await refused(() => {}, { channel: 1 }, /is not charging/);
  await refused((f) => f.input.set(0x204, 0xffd3), {}, /is not charging/);
  await refused((f) => f.input.set(7, 1110), {}, /not supported/);
});

test('USB amps: a current above both the old and the new limit stops the channel', async () => {
  const { fake, amps } = await chargingAt([50, 4200], (f) => { f.onModify = 'surge'; });
  await assert.rejects(amps(), (e) => e instanceof StartError && e.stopped && /current is 2\.00 A/.test(e.message));
  assert.equal(fake.input.get(0x204), 0);
});

test('USB amps: the channel is still watched after the current followed', async () => {
  const { fake, amps } = await chargingAt();
  // After the order come the lock, the selection and then the reads: the surge starts with the second one.
  const send = fake.send.bind(fake);
  let after = 0;
  fake.send = (q) => { if (fake.modified && ++after === 5) fake.input.set(0x204, 200); return send(q); };
  await assert.rejects(amps(), (e) => e instanceof StartError && e.stopped && /current is 2\.00 A/.test(e.message));
});

test('USB amps: without the order the old limits are put back', async () => {
  const { fake, usb, amps } = await chargingAt();
  const change = amps();
  const send = fake.send.bind(fake);
  fake.send = async (q) => { await send(q); if (fake.limits[0] === 20) void usb.stopChannel(2); };
  await assert.rejects(change, /Stop was pressed|not charging/);
  assert.deepEqual([fake.limits, fake.modified], [[50, 4200], 0]);
});

test('USB amps: says so when the old limits cannot be put back', async () => {
  const { fake, usb, amps } = await chargingAt();
  const change = amps();
  const send = fake.send.bind(fake);
  let writes = 0;
  let stopped = false;
  fake.send = async (q) => {
    if (q[2] === 0x10 && q[3] === 0x80 && q[4] === 5 && ++writes === 2) {
      fake.replies.push(Uint8Array.of(4, 0x30, 0x90, 4));
      return;
    }
    await send(q);
    if (fake.limits[0] === 20 && !stopped) { stopped = true; void usb.stopChannel(2); } // once: the limit stays
  };
  await assert.rejects(change, /could not be put back/);
  assert.equal(fake.modified, 0);
});

/** A 1S discharge to 3.3 V on CH-2 at 0.45 A, with a memory that allows 0.5 A. */
async function dischargingAt(limits = [50, 3300]) {
  const { fake, usb, start } = await startable(() => {}, 10, false);
  fake.startCurrent = -45;
  await start({ program: 'discharge', limits: { chargeA: 0, dischargeA: 0.5, maxV: 4.4 } });
  fake.limits = limits;
  fake.writes.length = 0;
  // The fake sets the current to what was written; a discharge reads it as negative.
  const send = fake.send.bind(fake);
  fake.send = async (q) => { await send(q); const c = fake.input.get(0x204)!; if (fake.modified && c > 0 && c < 0x8000) fake.input.set(0x204, 0x10000 - c); };
  const change = (over: Partial<ModifyRequest> = {}) => usb.changeLimits({ channel: 2, program: 'discharge', from: 0.5, to: 0.2, maxA: 0.5, fromMV: 3300, toMV: 3500, floorMV: 3300, ceilingMV: 3800, cells: 1, minV: 2.9, maxV: 4.4, ...over });
  return { fake, usb, change };
}

test('USB amps: a discharge gets a new current and end voltage', async () => {
  const { fake, change } = await dischargingAt();
  const r = await change();
  assert.deepEqual([r.followed, r.status.currentA, r.status.run], [true, -0.2, 13]);
  assert.deepEqual([fake.limits, fake.modified], [[20, 3500], 1]);
});

test('USB amps: a discharge is not taken below the memory, above its current, or with other registers', async () => {
  const { fake, change } = await dischargingAt();
  await assert.rejects(change({ toMV: 3200 }), /3\.3 to 3\.8 V/);
  await assert.rejects(change({ toMV: 3900 }), /3\.3 to 3\.8 V/);
  await assert.rejects(change({ to: 0.6 }), /from 0.05 to 0.5 A/);
  await assert.rejects(change({ program: 'charge', toMV: 3300 }), /is not charging/);
  assert.deepEqual(fake.writes, []);
  fake.limits = [50, 4200];
  await assert.rejects(change(), /not understood/);
  assert.equal(fake.modified, 0);
});

test('USB amps: a pack is written in the form it was read, for one cell or all', async () => {
  for (const [read, written] of [[3300, 3500], [9900, 10500]]) {
    const { fake, change } = await dischargingAt([50, read!]);
    fake.input.set(0x206, 11400);
    await change({ cells: 3, maxV: 13, minV: 8.7 });
    assert.equal(fake.limits[1], written);
  }
});

test('USB amps: a discharge that goes too low is stopped', async () => {
  const { fake, change } = await dischargingAt();
  const send = fake.send.bind(fake);
  fake.send = (q) => { if (fake.modified) fake.input.set(0x206, 2800); return send(q); };
  await assert.rejects(change(), (e) => e instanceof StartError && e.stopped && /down to 2\.80 V/.test(e.message));
});

test('USB amps: order 2 is never given by another call', async () => {
  const { usb } = await chargingAt();
  await assert.rejects((usb as unknown as { giveOrder(o: number): Promise<void> }).giveOrder(2), /Refused to write/);
});

test('live: known control numbers are named, others stay numbers', () => {
  assert.deepEqual([3, 2, 4].map((n) => controlText(n).split(':')[0]), ['O.CC', 'B.CV', 'C.CP']);
  assert.equal(controlText(0), '');
  assert.deepEqual([1, 7].map((n) => controlText(n).split(':')[0]), ['O.CV', 'I.CC']);
  assert.equal(controlText(13), 'control 13');
});

test('live: an error code gets the manual message of its high byte', () => {
  assert.equal(errorText(1280), 'Low battery voltage');
  assert.equal(errorText((21 << 8) | 3), 'Balance port connection error');
  assert.equal(errorText(14 << 8), '');
});

test('live: every status with a name is known, others are not', () => {
  const c = { run: 0, currentA: 0, question: 0 } as Parameters<typeof stateText>[1];
  for (let run = 0; run < 64; run++) {
    const named = !stateText({ state: 'running', since: 0, at: 0 }, { ...c, run }).startsWith('Status ');
    if (run > 1) assert.equal(isKnownStatus(run), named || run === 40, `status ${run}`); // 40 is told apart by follow()
  }
});
