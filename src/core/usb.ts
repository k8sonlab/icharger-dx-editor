// Reading and writing a charger over USB (Modbus inside 64-byte HID reports). Browser-safe, no Node-only APIs.
// Frame layout and addresses come from Junsi's "iCharger MODBUS Protocol (V2.1)"; see docs/usb.md.
//
// Reading writes only "Select MEMORY", which picks the memory that the next read returns. writeMemory(),
// addMemory(), deleteMemory(), writeOrder() and writeSystem() change what is stored. stopChannel() and clearChannel()
// give the stop order. Nothing here can start a channel. Every write goes through mayWrite(), which
// knows no other addresses.

import { FILE_SIZE, ORDER_OFFSET, RECORDS_OFFSET, RECORD_SIZE, MAX_MEMORIES, USER_MARKER, parseBak, validOrder, type Bak } from './bak.ts';
import { CHARGERS, type Charger } from './chargers.ts';
import { isOpen, isReady } from './live.ts';
import { layoutProblems } from './review.ts';
import { getSystem, systemProblem, systemSize } from './system.ts';

export const USB_VENDOR = 0x0483;
export const USB_PRODUCT = 0x5751; // shared by several models, so the model is read from the charger

export const REPORT_SIZE = 64;
const FRAME_TYPE = 0x30;
const READ_HOLDING = 3;
const READ_INPUT = 4;
const WRITE = 0x10;
const MAX_READ = 30; // registers in one report
const MAX_WRITE = 28;

const SYSTEM = 0x8400;
const ORDER = 0x8800;
const MEMORY = 0x8c00;
const SELECT_MEMORY = 0x8001;
const SELECT_CHANNEL = 0x8002; // 0 = CH-1, 1 = CH-2
const ORDER_LOCK = 0x8003;
const GIVE_ORDER = 0x8004;
const UNLOCK = 0x55aa;
const LOCK = 0;
const STOP = 0; // stops the selected channel; when it is stopped already, clears its results
const SAVE_SYSTEM = 3; // stores the setup at 0x8400 for good
const SAVE_LIST = 4; // stores the list at 0x8800 for good
const SAVE_MEMORY = 5; // stores the memory at 0x8C00 for good. 1 (run) and the others are not used.

export const SYSTEM_BYTES = 0xb4; // the block at 0x0200 of a .bak
const ORDER_BYTES = 2 + MAX_MEMORIES; // the table at 0x0A00
export const MEMORY_BYTES = 0xc0; // the first part of a 256-byte record; the rest is 0xFF in a .bak

export const SYSTEM_OFFSET = 0x0200;

/** Carries whole reports. The browser and the tests each have their own. */
export interface HidLink {
  send(report: Uint8Array): Promise<void>;
  /** The next report, or null when none came in time. */
  receive(timeoutMs: number): Promise<Uint8Array | null>;
  /** Drops reports that arrived without being asked for. */
  drain(): void;
}

export interface UsbInfo { deviceId: number; model: string | null; firmware: number; hardware: number; systemBytes: number; memoryBytes: number }

/** Everything that can be read from a charger and put back later. Holds no serial number. */
export interface UsbSnapshot {
  deviceId: number;
  firmware: number;
  hardware: number;
  system: Uint8Array;
  order: Uint8Array;
  memories: (Uint8Array | null)[]; // by slot; null where a memory was deleted
}

export interface ChannelStatus {
  run: number; // 0 = ready; for the others see live.ts
  error: number;
  inputV: number;
  outputV: number;
  currentA: number; // negative while discharging
  capacityMAh: number;
  internalC: number;
  externalC: number;
  cellsMV: number[]; // only the cells that are connected
}

/** The profile of a device ID, if a charger with it has been read before. */
const chargerOf = (deviceId: number): Charger | undefined => CHARGERS.find((c) => c.usb?.id === deviceId);

/** 1109 is shown as 1.19 on the charger. */
export const firmwareText = (v: number) => `${Math.floor(v / 1000)}.${Math.floor((v % 1000) / 100)}${v % 100}`;

export const canWrite = (c: { deviceId: number; firmware: number }) => chargerOf(c.deviceId)?.usb?.write.includes(c.firmware) ?? false;

/** Stopping a channel was tried with this model and firmware. */
export const canStop = (c: { deviceId: number; firmware: number }) => chargerOf(c.deviceId)?.usb?.stop.includes(c.firmware) ?? false;

/** The only registers this program may ever write. */
function mayWrite(address: number, values: readonly number[]): boolean {
  if (address === SELECT_MEMORY) return values.length === 1 && values[0]! < MAX_MEMORIES;
  if (address === SELECT_CHANNEL) return values.length === 1 && (values[0] === 0 || values[0] === 1);
  if (address === ORDER_LOCK) return values.length === 1 && (values[0] === UNLOCK || values[0] === LOCK);
  if (address === GIVE_ORDER) return values.length === 1 && [STOP, SAVE_SYSTEM, SAVE_LIST, SAVE_MEMORY].includes(values[0]!);
  if (address >= SYSTEM && address < ORDER) return values.length > 0 && address + values.length <= SYSTEM + SYSTEM_BYTES / 2;
  if (address >= ORDER && address < MEMORY) return values.length > 0 && address + values.length <= ORDER + ORDER_BYTES / 2;
  return address >= MEMORY && values.length > 0 && address + values.length <= MEMORY + MEMORY_BYTES / 2;
}

/** A write that did not end as it should. */
export class WriteError extends Error {
  /** What the charger holds now, when that is neither the old nor the new version. */
  readonly found: Uint8Array | null;
  /** False when the charger surely still holds the old version. */
  readonly maybeChanged: boolean;
  constructor(message: string, maybeChanged: boolean, found: Uint8Array | null = null) {
    super(message);
    this.maybeChanged = maybeChanged;
    this.found = found;
  }
}

/** A channel is not ready, so memories and setup are not touched. Live values can still be read. */
export class ChannelInUseError extends Error {
  constructor(channel: number) {
    super(`Channel ${channel} is in use. Stop it and go back to the main screen of the charger first`);
  }
}

/** The slots in a list block, in display order. Throws when it cannot be a list. */
function listed(list: Uint8Array): number[] {
  const slots = Array.from(list.subarray(2, 2 + list[0]!));
  if (list.length !== ORDER_BYTES || list[0]! < 1 || list[0]! > MAX_MEMORIES || !validOrder(slots)) {
    throw new Error('The memory list is damaged');
  }
  return slots;
}

/** `list` with another order. Entries that are no longer used become 0xFF, as on the charger; the rest stay as they are. */
export function listWith(list: Uint8Array, order: readonly number[]): Uint8Array {
  const out = Uint8Array.from(list);
  if (order.length < list[0]!) out.fill(0xff, 2 + order.length, 2 + list[0]!);
  out[0] = order.length;
  out.set(order, 2);
  listed(out);
  return out;
}

/** The one slot that `more` has and `less` has not, when that is the only difference. */
function extraSlot(less: Uint8Array, more: Uint8Array): number {
  const extra = listed(more).filter((s) => !listed(less).includes(s));
  if (extra.length !== 1 || String(listed(more).filter((s) => s !== extra[0])) !== String(listed(less))) {
    throw new Error('The new list changes more than one memory');
  }
  return extra[0]!;
}

/**
 * Why `next` may not replace `old` as the charger setup, or null. Only bytes of writable settings may differ, and
 * unless an earlier version is put back, a changed setting must be within its limits.
 */
function setupProblem(charger: Charger, old: Uint8Array, next: Uint8Array, putBack: boolean): string | null {
  const known = new Set<number>();
  for (const d of charger.system ?? []) {
    if (!d.writable) continue;
    const at = d.offset - SYSTEM_OFFSET;
    let changed = false;
    for (let i = at; i < at + systemSize(d); i++) {
      known.add(i);
      changed ||= old[i] !== next[i];
    }
    if (!changed || putBack) continue;
    const file = new Uint8Array(SYSTEM_OFFSET + SYSTEM_BYTES);
    file.set(next, SYSTEM_OFFSET);
    const problem = systemProblem(d, getSystem(file, d));
    if (problem) return `${d.section}, ${d.label}: ${problem}`;
  }
  return next.some((v, i) => v !== old[i] && !known.has(i)) ? 'This would change bytes of the setup that are not known settings' : null;
}

const isUserMemory = (m: Uint8Array) => (m[0]! | (m[1]! << 8)) === USER_MARKER;

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

const s16 = (v: number) => (v >= 0x8000 ? v - 0x10000 : v);

export class UsbCharger {
  private queue: Promise<unknown> = Promise.resolve();
  private failed: Error | null = null;
  private busy = false;
  private readonly link: HidLink;
  private readonly timeoutMs: number;
  private readonly settleMs: number; // how long a stop may take to show

  constructor(link: HidLink, timeoutMs = 1500, settleMs = 4000) {
    this.link = link;
    this.timeoutMs = timeoutMs;
    this.settleMs = settleMs;
  }

  /** False once an answer was missed: connect again. */
  get usable(): boolean { return this.failed === null; }

  /** One request at a time: replies carry no number that says which request they belong to. */
  private exchange(pdu: number[], isReply: (r: Uint8Array) => boolean): Promise<Uint8Array> {
    const run = async () => {
      if (this.failed) throw this.failed;
      const report = new Uint8Array(REPORT_SIZE);
      report.set([pdu.length + 2, FRAME_TYPE, ...pdu]);
      this.link.drain();
      await this.link.send(report);
      const end = Date.now() + this.timeoutMs;
      for (let left = this.timeoutMs; left > 0; left = end - Date.now()) {
        const r = await this.link.receive(left);
        if (!r) break;
        if (r.length < 4 || r[1] !== FRAME_TYPE) continue; // log output for other software
        if (r[2] === (pdu[0]! | 0x80)) throw new Error(`The charger refused a request (code ${r[3]})`);
        if (r[2] === pdu[0] && isReply(r)) return r;
      }
      // A late reply could be taken for the answer to a later request, so this connection is not used again.
      this.failed = new Error('The charger did not answer. Unplug the cable, plug it in and connect again');
      throw this.failed;
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  private async read(fn: number, address: number, count: number): Promise<number[]> {
    const out: number[] = [];
    while (out.length < count) {
      const n = Math.min(MAX_READ, count - out.length);
      const at = address + out.length;
      const r = await this.exchange([fn, at >> 8, at & 0xff, 0, n], (x) => x[3] === n * 2 && x.length >= 4 + n * 2);
      for (let i = 0; i < n; i++) out.push((r[4 + 2 * i]! << 8) | r[5 + 2 * i]!);
    }
    return out;
  }

  /** Registers arrive high byte first; the charger's own memory, like a .bak, has the low byte first. */
  private async readBytes(address: number, length: number): Promise<Uint8Array> {
    const regs = await this.read(READ_HOLDING, address, length / 2);
    return Uint8Array.from(regs.flatMap((v) => [v & 0xff, v >> 8]));
  }

  private async write(address: number, values: readonly number[]): Promise<void> {
    if (values.length > MAX_WRITE || !mayWrite(address, values)) throw new Error(`Refused to write to 0x${address.toString(16)}`);
    await this.exchange([WRITE, address >> 8, address & 0xff, 0, values.length, values.length * 2, ...values.flatMap((v) => [v >> 8, v & 0xff])],
      (r) => r[3] === address >> 8 && r[4] === (address & 0xff) && r[6] === values.length);
  }

  private async selectMemory(slot: number): Promise<void> {
    await this.write(SELECT_MEMORY, [slot]);
    const [now] = await this.read(READ_HOLDING, SELECT_MEMORY, 1);
    if (now !== slot) throw new Error(`The charger did not select memory ${slot}`);
  }

  async info(): Promise<UsbInfo> {
    const r = await this.read(READ_INPUT, 0, 11); // 1 to 6 are the serial number, which is not kept
    return { deviceId: r[0]!, model: chargerOf(r[0]!)?.name ?? null, firmware: r[7]!, hardware: r[8]!, systemBytes: r[9]!, memoryBytes: r[10]! };
  }

  /** `channel` is 1 or 2. */
  async channel(channel: number): Promise<ChannelStatus> {
    let r = await this.read(READ_INPUT, channel * 0x100, 58);
    // The charger now and then answers with its "no value" mark instead of a status.
    for (let i = 0; i < 3 && r[55] === 0x8000; i++) r = await this.read(READ_INPUT, channel * 0x100, 58);
    if (r[55] === 0x8000) throw new Error(`Channel ${channel} gave no status`);
    return {
      run: r[55]!, error: r[56]!, inputV: r[5]! / 1000, outputV: r[6]! / 1000, currentA: s16(r[4]!) / 100,
      capacityMAh: ((r[8]! << 16) | r[7]!), internalC: s16(r[9]!) / 10, externalC: s16(r[10]!) / 10,
      cellsMV: r.slice(11, 27).filter((v) => v > 0 && v < 6000),
    };
  }

  private async assertIdle(): Promise<void> {
    for (const n of [1, 2]) {
      const c = await this.channel(n);
      if (!isReady(c)) throw new ChannelInUseError(n);
    }
  }

  /** Pull and write each select memories, so they never run at the same time. */
  private async alone<T>(work: () => Promise<T>): Promise<T> {
    if (this.busy) throw new Error('The charger is still being read or written');
    this.busy = true;
    try { return await work(); } finally { this.busy = false; }
  }

  /**
   * Stops a channel (1 or 2) and waits until its current is 0. The results stay on the charger. Nothing is sent when it
   * is not running, because a second stop would clear them; `starting` says that status 1 is a start under way. Any
   * error means that the channel may still be running.
   */
  async stopChannel(channel: number, starting = false): Promise<ChannelStatus> {
    // A start has no current yet, so status 1 has to last before it counts as stopped.
    const hold = starting ? this.settleMs * 0.6 : 0;
    return this.giveStop(channel, (c) => isReady(c) || (isOpen(c) && !starting), (c) => isReady(c) || isOpen(c), 'still runs', hold);
  }

  /** Clears the results of a stopped channel, which makes it ready again. Refused while it runs. */
  async clearChannel(channel: number): Promise<ChannelStatus> {
    return this.giveStop(channel, (c) => {
      if (!isReady(c) && !isOpen(c)) throw new Error(`Channel ${channel} is running, so nothing was cleared`);
      return isReady(c);
    }, isReady, 'did not go back to ready');
  }

  private async giveStop(channel: number, nothingToDo: (c: ChannelStatus) => boolean, done: (c: ChannelStatus) => boolean, otherwise: string, holdMs = 0): Promise<ChannelStatus> {
    if (channel !== 1 && channel !== 2) throw new Error(`There is no channel ${channel}`);
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // Both channels may be stopped right after each other: wait for the first one instead of refusing.
    for (const end = Date.now() + this.settleMs + 1000; this.busy && Date.now() < end;) await pause(20);
    return this.alone(async () => {
      if (!canStop(await this.info())) throw new Error('Stopping over USB is not supported for this charger or its firmware yet');
      const now = await this.channel(channel);
      if (nothingToDo(now)) return now;
      const [selected] = await this.read(READ_HOLDING, SELECT_CHANNEL, 1);
      await this.write(SELECT_CHANNEL, [channel - 1]);
      const [is] = await this.read(READ_HOLDING, SELECT_CHANNEL, 1);
      if (is !== channel - 1) throw new Error(`The charger did not select channel ${channel}`);
      await this.giveOrder(STOP);
      try {
        let since: number | null = null;
        for (const end = Date.now() + this.settleMs; ;) {
          const c = await this.channel(channel);
          since = done(c) ? since ?? Date.now() : null;
          if (since !== null && (isReady(c) || Date.now() - since >= holdMs)) return c;
          if (Date.now() >= end) throw new Error(`Channel ${channel} ${otherwise}`);
          await pause(Math.min(200, this.settleMs));
        }
      } finally {
        if (!this.failed && (selected === 0 || selected === 1)) await this.write(SELECT_CHANNEL, [selected]).catch(() => {});
      }
    });
  }

  private async giveOrder(order: number, ordering: () => void = () => {}): Promise<void> {
    await this.write(ORDER_LOCK, [UNLOCK]);
    ordering();
    try { await this.write(GIVE_ORDER, [order]); } finally { if (!this.failed) await this.write(ORDER_LOCK, [LOCK]); }
  }

  /** Reads all settings and memories. Refused unless both channels are ready, because it selects each memory in turn. */
  pull(progress: (done: number, total: number) => void = () => {}): Promise<UsbSnapshot> {
    return this.alone(() => this.pullAll(progress));
  }

  private async pullAll(progress: (done: number, total: number) => void): Promise<UsbSnapshot> {
    const info = await this.info();
    if (!info.model) throw new Error(`This model (ID ${info.deviceId}) is not known yet, so only its ID was read. USB works with: ${CHARGERS.filter((c) => c.usb).map((c) => c.name).join(', ')}`);
    if (info.systemBytes !== SYSTEM_BYTES || info.memoryBytes !== MEMORY_BYTES) {
      throw new Error(`This ${info.model} (firmware ${firmwareText(info.firmware)}) stores its memories in another layout`);
    }
    await this.assertIdle();
    const system = await this.readBytes(SYSTEM, SYSTEM_BYTES);
    const order = await this.readBytes(ORDER, ORDER_BYTES);
    const count = order[0]!;
    if (count > MAX_MEMORIES) throw new Error(`The charger reports ${count} memories, more than it can hold`);
    const [selected] = await this.read(READ_HOLDING, SELECT_MEMORY, 1);
    const slots = listed(order).sort((a, b) => a - b);
    const memories = Array.from({ length: slots.at(-1)! + 1 }, (): Uint8Array | null => null);
    try {
      for (const [n, slot] of slots.entries()) {
        progress(n, count);
        await this.selectMemory(slot);
        memories[slot] = await this.readBytes(MEMORY, MEMORY_BYTES);
      }
    } finally {
      // Back to the memory that was selected; when the connection is gone there is nothing left to restore it on.
      if (!this.failed) await this.selectMemory(selected!);
    }
    progress(count, count);
    const snapshot = { deviceId: info.deviceId, firmware: info.firmware, hardware: info.hardware, system, order, memories };
    snapshotToBak(snapshot); // throws when the parts do not fit together
    return snapshot;
  }

  /**
   * Replaces one user memory for good and checks the result. `expected` is what the charger should hold now; when it
   * holds something else, nothing is written. A plain Error means that nothing was written, a WriteError says more.
   */
  writeMemory(slot: number, expected: Uint8Array, next: Uint8Array): Promise<void> {
    return this.alone(() => this.replaceMemory(slot, expected, next));
  }

  private async replaceMemory(slot: number, expected: Uint8Array, next: Uint8Array): Promise<void> {
    if (expected.length !== MEMORY_BYTES || next.length !== MEMORY_BYTES) throw new Error('A memory has another size than expected');
    if (!isUserMemory(expected) || !isUserMemory(next)) throw new Error('Built-in memories are not written');
    await this.assertWritable();
    if (!listed(await this.readBytes(ORDER, ORDER_BYTES)).includes(slot)) throw new Error(`The charger has no memory ${slot}. Connect again to get the current list`);
    const [selected] = await this.read(READ_HOLDING, SELECT_MEMORY, 1);
    let started = false; // from the first byte sent on, a failure is a WriteError
    let ordered = false; // from here on the stored memory may have changed
    try {
      await this.selectMemory(slot);
      if (!same(await this.readBytes(MEMORY, MEMORY_BYTES), expected)) {
        throw new Error('This memory was changed on the charger since it was read (running it counts as a change). Connect again to get the current version');
      }
      started = true;
      await this.save(MEMORY, next, SAVE_MEMORY, () => { ordered = true; });
      const found = await this.stored(slot);
      if (!same(found, next)) {
        throw same(found, expected)
          ? new WriteError('The charger did not store the change. It still holds the old version', false)
          : new WriteError('The charger stored something else than was sent', true, found);
      }
    } catch (e) {
      if (!started || e instanceof WriteError) throw e;
      const found = this.failed ? null : await this.stored(slot).catch(() => null);
      const old = found ? same(found, expected) : !ordered;
      throw new WriteError((e as Error).message, !old, old ? null : found);
    } finally {
      if (!this.failed) await this.selectMemory(selected!).catch(() => {}); // the outcome above matters more
    }
  }

  /**
   * Replaces the charger setup for good and checks the result. `expected` is what the charger should hold now; when it
   * holds something else, nothing is written. `next` may differ from it in writable settings only. `putBack` is for
   * undoing a write: the old values came from the charger, so they are not held to the limits. A plain Error means
   * that nothing was written, a WriteError says more.
   */
  writeSystem(expected: Uint8Array, next: Uint8Array, putBack = false): Promise<void> {
    return this.alone(async () => {
      if (expected.length !== SYSTEM_BYTES || next.length !== SYSTEM_BYTES) throw new Error('The charger setup has another size than expected');
      const [old, wanted] = [Uint8Array.from(expected), Uint8Array.from(next)]; // the caller may go on editing
      const problem = setupProblem(await this.assertWritable(), old, wanted, putBack);
      if (problem) throw new Error(problem);
      if (!same(await this.readBytes(SYSTEM, SYSTEM_BYTES), old)) {
        throw new Error('The charger setup was changed on the charger since it was read. Connect again to get the current version');
      }
      await this.saveBlock(SYSTEM, SAVE_SYSTEM, old, wanted, 'setup');
    });
  }

  private async assertWritable(): Promise<Charger> {
    const info = await this.info();
    const charger = chargerOf(info.deviceId);
    if (!charger || !canWrite(info) || info.systemBytes !== SYSTEM_BYTES || info.memoryBytes !== MEMORY_BYTES) {
      throw new Error('Writing is not supported for this charger or its firmware yet');
    }
    await this.assertIdle();
    return charger;
  }

  /** Sends a block and has it stored. `ordering` runs just before the point from which the stored bytes may change. */
  private async save(address: number, bytes: Uint8Array, order: number, ordering: () => void): Promise<void> {
    // Nothing is read between here and the order: a read could load the stored block over the new bytes.
    for (let at = 0; at < bytes.length / 2; at += MAX_WRITE) {
      const n = Math.min(MAX_WRITE, bytes.length / 2 - at);
      await this.write(address + at, Array.from({ length: n }, (_, i) => bytes[2 * (at + i)]! | (bytes[2 * (at + i) + 1]! << 8)));
    }
    await this.giveOrder(order, ordering);
  }

  /**
   * Adds a user memory in a free slot. `before` is the list the charger should hold now, `after` the same list with the
   * new slot in it. The memory is stored and checked first; until the list names it, the charger ignores it.
   */
  addMemory(before: Uint8Array, after: Uint8Array, memory: Uint8Array): Promise<void> {
    return this.alone(async () => {
      const slot = extraSlot(before, after);
      if (!same(listWith(before, listed(after)), after)) throw new Error('The new list changes more than one memory');
      if (memory.length !== MEMORY_BYTES || !isUserMemory(memory)) throw new Error('Only a memory of your own can be added');
      await this.assertWritable();
      await this.assertList(before);
      const [selected] = await this.read(READ_HOLDING, SELECT_MEMORY, 1);
      try {
        await this.selectMemory(slot);
        try {
          await this.save(MEMORY, memory, SAVE_MEMORY, () => {});
          if (!same(await this.stored(slot), memory)) throw new Error('The charger did not store the new memory as sent');
        } catch (e) { throw new WriteError((e as Error).message, false); } // not in the list, so not in use
        await this.saveBlock(ORDER, SAVE_LIST, before, after, 'list');
      } finally {
        if (!this.failed) await this.selectMemory(selected!).catch(() => {});
      }
    });
  }

  /**
   * Takes one user memory off the list, as deleting it on the charger does: its bytes stay, but the slot is free.
   * `before` is the list the charger should hold now, `memory` what is to be deleted. Refused when either was changed.
   */
  deleteMemory(before: Uint8Array, after: Uint8Array, memory: Uint8Array): Promise<void> {
    return this.alone(async () => {
      const slot = extraSlot(after, before);
      if (!same(listWith(before, listed(after)), after)) throw new Error('The new list changes more than one memory');
      if (memory.length !== MEMORY_BYTES || !isUserMemory(memory)) throw new Error('Built-in memories cannot be deleted');
      await this.assertWritable();
      await this.assertList(before);
      const other = listed(after)[0]!;
      const [selected] = await this.read(READ_HOLDING, SELECT_MEMORY, 1);
      try {
        await this.selectMemory(slot);
        if (!same(await this.readBytes(MEMORY, MEMORY_BYTES), memory)) throw new Error('This memory was changed on the charger since it was read (running it counts as a change). Connect again to get the current version');
        await this.selectMemory(other); // not the one that goes
        await this.saveBlock(ORDER, SAVE_LIST, before, after, 'list');
      } finally {
        if (!this.failed) await this.selectMemory(selected === slot ? other : selected!).catch(() => {});
      }
    });
  }

  /**
   * Changes the order of the list. `before` is the list the charger should hold now, `after` the same memories in
   * another order. No memory is selected or written.
   */
  writeOrder(before: Uint8Array, after: Uint8Array): Promise<void> {
    return this.alone(async () => {
      const [old, next] = [Uint8Array.from(before), Uint8Array.from(after)]; // the caller may go on editing
      const sorted = (list: Uint8Array) => String(listed(list).sort((a, b) => a - b));
      if (sorted(old) !== sorted(next) || !same(listWith(old, listed(next)), next)) throw new Error('The new list changes more than the order');
      await this.assertWritable();
      await this.assertList(old);
      await this.saveBlock(ORDER, SAVE_LIST, old, next, 'list');
    });
  }

  private async assertList(expected: Uint8Array): Promise<void> {
    if (!same(await this.readBytes(ORDER, ORDER_BYTES), expected)) {
      throw new Error('The memory list was changed on the charger since it was read. Connect again to get the current version');
    }
  }

  /**
   * Replaces the list or the setup. If the charger ends up with anything else than the old or the new block, the old
   * one is put back at once.
   */
  private async saveBlock(address: number, order: number, old: Uint8Array, next: Uint8Array, what: 'list' | 'setup'): Promise<void> {
    let ordered = false;
    let reason = `The charger stored another ${what} than was sent`;
    try { await this.save(address, next, order, () => { ordered = true; }); } catch (e) {
      reason = (e as Error).message;
      if (this.failed) throw new WriteError(reason, ordered);
    }
    let found: Uint8Array | null = null;
    try {
      found = await this.readBytes(address, old.length);
      if (same(found, next)) return;
      if (same(found, old)) throw new WriteError(`The charger did not store the new ${what}`, false);
      await this.save(address, old, order, () => {});
      found = await this.readBytes(address, old.length);
    } catch (e) {
      if (e instanceof WriteError) throw e;
      throw new WriteError(found ? reason : (e as Error).message, true, found);
    }
    if (same(found, old)) throw new WriteError(`${reason}, so the old ${what} was put back`, false);
    throw new WriteError(reason, true, found);
  }

  /** The memory as stored. Visiting another memory first makes sure that it is not just the copy that was written. */
  private async stored(slot: number): Promise<Uint8Array> {
    await this.selectMemory(slot === 0 ? 1 : 0);
    await this.readBytes(MEMORY, MEMORY_BYTES);
    await this.selectMemory(slot);
    return this.readBytes(MEMORY, MEMORY_BYTES);
  }
}

export const modelOf = (s: UsbSnapshot) => chargerOf(s.deviceId)?.name ?? 'Unknown charger';

/**
 * The snapshot laid out like a .bak, so that the same forms and checks can show it. It is NOT a backup file:
 * the header cannot be read over USB and stays 0xFF, so the editor treats it as view only.
 */
export function snapshotToBak(s: UsbSnapshot): Bak {
  const bytes = new Uint8Array(FILE_SIZE).fill(0xff);
  bytes.set(s.system, SYSTEM_OFFSET);
  bytes.set(s.order, ORDER_OFFSET);
  s.memories.forEach((m, slot) => { if (m) bytes.set(m, RECORDS_OFFSET + slot * RECORD_SIZE); });
  const bak = parseBak(bytes, chargerOf(s.deviceId));
  if (String([...bak.order].sort((a, b) => a - b)) !== String(s.memories.flatMap((m, slot) => (m ? [slot] : [])))) throw new Error('The memory list does not match the number of memories');
  const problems = layoutProblems(bak);
  if (problems.length) throw new Error(problems.join(' '));
  return bak;
}

// ---------- USB backup file ----------
const FORMAT = 'icharger-usb-backup';
const FORMAT_VERSION = 2; // 1 could not leave out a deleted memory; it is still written when there is none
const toHex = (b: Uint8Array) => Array.from(b, (v) => v.toString(16).padStart(2, '0')).join('');

function fromHex(v: unknown, length: number, what: string): Uint8Array {
  if (typeof v !== 'string' || v.length !== length * 2 || !/^[0-9a-f]*$/.test(v)) throw new Error(`The backup is damaged: ${what}`);
  return Uint8Array.from({ length }, (_, i) => parseInt(v.slice(2 * i, 2 * i + 2), 16));
}

export function exportSnapshot(s: UsbSnapshot, appVersion: string, created: string): string {
  return JSON.stringify({
    format: FORMAT, formatVersion: s.memories.includes(null) ? FORMAT_VERSION : 1, appVersion, created, charger: modelOf(s),
    deviceId: s.deviceId, firmware: s.firmware, hardware: s.hardware,
    system: toHex(s.system), order: toHex(s.order), memories: s.memories.map((m) => m && toHex(m)),
  }, null, 2) + '\n';
}

export function importSnapshot(text: string): UsbSnapshot {
  let d: Record<string, unknown>;
  try { d = JSON.parse(text) as Record<string, unknown>; } catch { throw new Error('This is not a JSON file'); }
  if (d?.['format'] !== FORMAT) throw new Error('This is not a USB backup of this editor');
  if (d['formatVersion'] !== 1 && d['formatVersion'] !== FORMAT_VERSION) throw new Error('This USB backup was made by a newer version of the editor');
  const num = (key: string) => {
    const v = d[key];
    if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 0xffff) throw new Error(`The backup is damaged: ${key}`);
    return v as number;
  };
  if (!Array.isArray(d['memories']) || d['memories'].length > MAX_MEMORIES) throw new Error('The backup is damaged: memories');
  const s: UsbSnapshot = {
    deviceId: num('deviceId'), firmware: num('firmware'), hardware: num('hardware'),
    system: fromHex(d['system'], SYSTEM_BYTES, 'system'), order: fromHex(d['order'], ORDER_BYTES, 'order'),
    memories: d['memories'].map((m, i) => (m === null ? null : fromHex(m, MEMORY_BYTES, `memory ${i}`))),
  };
  if (!chargerOf(s.deviceId)) throw new Error('This USB backup is from a charger this editor does not know');
  snapshotToBak(s);
  return s;
}
