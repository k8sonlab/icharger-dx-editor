// Reading and writing a charger over USB (Modbus inside 64-byte HID reports). Browser-safe, no Node-only APIs.
// Frame layout and addresses come from Junsi's "iCharger MODBUS Protocol (V2.1)"; see docs/usb.md.
//
// Reading writes only "Select MEMORY", which picks the memory that the next read returns. writeMemory(),
// addMemory(), deleteMemory(), writeOrder() and writeSystem() change what is stored. stopChannel() and clearChannel()
// give the stop order. Only startChannel() can start one, answerQuestion() let one go on, and changeLimits()
// change the current of one, and for a discharge the voltage it ends at. Every write goes through mayWrite(), which
// knows no other addresses.

import { FILE_SIZE, ORDER_OFFSET, RECORDS_OFFSET, RECORD_SIZE, MAX_MEMORIES, USER_MARKER, parseBak, validOrder, type Bak } from './bak.ts';
import { CHARGERS, type Charger } from './chargers.ts';
import { hasFailed, hasFinished, isAsking, isOpen, isReady } from './live.ts';
import { PROGRAM_NUMBER, beyond, type Limits, type Program } from './start.ts';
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
const SELECT_PROGRAM = 0x8000;
const SELECT_MEMORY = 0x8001;
const SELECT_CHANNEL = 0x8002; // 0 = CH-1, 1 = CH-2
const ORDER_LOCK = 0x8003;
const GIVE_ORDER = 0x8004;
const LIMITS = 0x8005; // limit current, then limit voltage, of the run that order 2 changes. Units not documented
const UNLOCK = 0x55aa;
const LOCK = 0;
const YES = 8; // answers to a question on the charger's screen
const NO = 9;
const STOP = 0; // stops the selected channel; when it is stopped already, clears its results
const RUN = 1; // starts the selected program with the selected memory on the selected channel
const MODIFY = 2; // takes the two limits over for the running channel
const SAVE_SYSTEM = 3; // stores the setup at 0x8400 for good
const SAVE_LIST = 4; // stores the list at 0x8800 for good
const SAVE_MEMORY = 5; // stores the memory at 0x8C00 for good. The others are not used.

export const SYSTEM_BYTES = 0xb4; // the block at 0x0200 of a .bak
const RUN_COUNTER = 0x3b; // two bytes in a memory, raised by every run
const ORDER_BYTES = 2 + MAX_MEMORIES; // the table at 0x0A00
export const MEMORY_BYTES = 0xc0; // the first part of a 256-byte record; the rest is 0xFF in a .bak

export const SYSTEM_OFFSET = 0x0200;

/** Carries whole reports. The browser and the tests each have their own. */
export interface HidLink {
  send(report: Uint8Array): Promise<void>;
  /** The next report, or null when none came in time. */
  receive(timeoutMs: number): Promise<Uint8Array | null>;
  /** Drops reports that arrived without being asked for. */
  drain(): Uint8Array[] | void; // the dropped reports, when the link can tell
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
  question: number; // the number of the question that waits on the charger's screen, or 0
  // These stay from the last run while the channel is ready:
  timeS: number;
  powerW: number; // negative while discharging
  cellsMOhm: number[]; // one for each of cellsMV; 0 where it is not measured
  packMOhm: number; // of all cells together
  lineMOhm: number; // of the wires; 0 where it is not measured
  balancing: boolean; // any cell
  cellsBalancing: boolean[]; // one for each of cellsMV
  cycles: number;
  control: number | null; // the charger's number for what limits it (O.CC, O.CV, I.CC…); names in live.ts
}

/** The start of a report, for the debug log. Never its data, which can hold the serial number. */
const head = (r: Uint8Array) => Array.from(r.subarray(0, 4), (v) => v.toString(16).padStart(2, '0')).join(' ');

const hex = (v: number) => `0x${v.toString(16).padStart(4, '0')}`;

/** A request in words. */
function asked(pdu: readonly number[]): string {
  const address = (pdu[1]! << 8) | pdu[2]!;
  const at = hex(address);
  if (pdu[0] !== WRITE) return `read ${pdu[0] === READ_INPUT ? 'input' : 'holding'} ${at} x${pdu[4]}`;
  // Only the control registers show their value. The others hold memories, the list and the setup.
  return address < SYSTEM ? `write ${at} = ${(pdu[6]! << 8) | pdu[7]!}` : `write ${at} x${pdu[4]}`;
}

const SLOW_MS = 500; // an answer that took longer is worth a line in the log

/** The profile of a device ID, if a charger with it has been read before. */
const chargerOf = (deviceId: number): Charger | undefined => CHARGERS.find((c) => c.usb?.id === deviceId);

/** 1109 is shown as 1.19 on the charger. */
export const firmwareText = (v: number) => `${Math.floor(v / 1000)}.${Math.floor((v % 1000) / 100)}${v % 100}`;

export const canWrite = (c: { deviceId: number; firmware: number }) => chargerOf(c.deviceId)?.usb?.write.includes(c.firmware) ?? false;

/** Stopping a channel was tried with this model and firmware. */
export const canStop = (c: { deviceId: number; firmware: number }) => chargerOf(c.deviceId)?.usb?.stop.includes(c.firmware) ?? false;

/** Starting a channel was tried with this model and firmware. */
export const canStart = (c: { deviceId: number; firmware: number }) => canStop(c) && (chargerOf(c.deviceId)?.usb?.start.includes(c.firmware) ?? false);

/** Memories may be read while a channel runs with this model and firmware. */
export const canReadRunning = (c: { deviceId: number; firmware: number }) => chargerOf(c.deviceId)?.usb?.readRunning?.includes(c.firmware) ?? false;

/** Whether a running channel changed in a way that reading should never cause. A rise after a start is slower than this. */
export function disturbed(before: ChannelStatus, now: ChannelStatus): boolean {
  if (isReady(before) || hasFailed(before)) return false;
  return hasFailed(now) || before.currentA * now.currentA < 0 || Math.abs(now.currentA) > Math.abs(before.currentA) * 1.2 + 0.3;
}

/** Why a memory cannot be started from here although its settings are fine, or null. */
export function startNumberProblem(deviceId: number, slot: number, position: number): string | null {
  return chargerOf(deviceId)?.usb?.startBy || slot === position ? null
    : `It is in slot ${slot} but at position ${position} in the list, and which of the two the charger goes by has not been tried yet`;
}

/** The only registers this program may ever write. RUN and YES are checked once more in write(). */
function mayWrite(address: number, values: readonly number[]): boolean {
  if (address === SELECT_PROGRAM) return values.length === 1 && Object.values(PROGRAM_NUMBER).includes(values[0]!);
  if (address === SELECT_MEMORY) return values.length === 1 && values[0]! < MAX_MEMORIES;
  if (address === SELECT_CHANNEL) return values.length === 1 && (values[0] === 0 || values[0] === 1);
  if (address === ORDER_LOCK) return values.length === 1 && (values[0] === UNLOCK || values[0] === LOCK);
  if (address === GIVE_ORDER) return values.length === 1 && [STOP, RUN, MODIFY, YES, NO, SAVE_SYSTEM, SAVE_LIST, SAVE_MEMORY].includes(values[0]!);
  if (address === LIMITS) return values.length === 2 && values.every((v) => Number.isInteger(v) && v > 0 && v <= 0xffff);
  if (address >= SYSTEM && address < ORDER) return values.length > 0 && address + values.length <= SYSTEM + SYSTEM_BYTES / 2;
  if (address >= ORDER && address < MEMORY) return values.length > 0 && address + values.length <= ORDER + ORDER_BYTES / 2;
  return address >= MEMORY && values.length > 0 && address + values.length <= MEMORY + MEMORY_BYTES / 2;
}

/** A write that did not end as it should. */
/** A start that failed after the order was given. `stopped`: the channel was stopped again, and its current is 0. */
export class StartError extends Error {
  readonly stopped: boolean;
  constructor(message: string, stopped: boolean) {
    super(message);
    this.stopped = stopped;
  }
}

export interface StartRequest {
  channel: number; // 1 or 2
  slot: number;
  program: Program;
  list: Uint8Array; // the list and the memory that the charger should hold now
  memory: Uint8Array;
  limits: Limits;
}

export interface ModifyRequest {
  channel: number; // 1 or 2
  program: 'charge' | 'discharge';
  from: number; // the current limit in A that the charger should hold now
  to: number;
  maxA: number; // the current saved in the memory
  fromMV: number; // the voltage of each cell that the charger should hold now: to charge to, or to discharge to
  toMV: number; // the same as fromMV for a charge, whose voltage is not changed from here
  floorMV: number; // toMV may not be below this
  ceilingMV: number; // or above this
  cells: number;
  minV: number; // the pack voltage that must not be passed, downwards
  maxV: number; // and upwards
}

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

/** See UsbCharger.inspect(). `fn` 3 reads holding registers, 4 input registers. */
export interface RawAccess {
  read(fn: 3 | 4, address: number, count: number): Promise<number[]>;
  selectMemory(slot: number): Promise<void>;
}

export class UsbCharger {
  private queue: Promise<unknown> = Promise.resolve();
  private failed: Error | null = null;
  private busy = false;
  private reading = false; // true during a pull, when an unanswered request may be sent again
  private readonly link: HidLink;
  private readonly timeoutMs: number;
  private readonly settleMs: number; // how long a stop may take to show
  private runAllowed = false; // true only while startChannel() or answerQuestion() gives its order
  private modifyAllowed = false; // true only while changeLimits() gives its order
  private readonly stops = [0, 0, 0]; // by channel: how often a stop was asked for
  private waiting = 0; // stops that wait for a read to end
  /** Also stop and start on a model where that was not tried yet. For the first tests on a real charger only. */
  trial = false;
  /** Told what was odd on the connection, for a debug log. Holds no serial number. */
  log: (text: string) => void = () => {};
  private readonly last: string[] = []; // by channel: the status last told to the log

  constructor(link: HidLink, timeoutMs = 3000, settleMs = 4000) {
    this.link = link;
    this.timeoutMs = timeoutMs;
    this.settleMs = settleMs;
  }

  private known: number | null = null; // the device ID of the first answer

  /** False once an answer was missed: connect again, or recover(). */
  get usable(): boolean { return this.failed === null; }

  /**
   * Tries to go on after a missed answer, for reading only. Waits until a late reply must have come, then asks
   * who is there. False when there is still no answer, or another charger.
   */
  async recover(): Promise<boolean> {
    if (!this.failed) return true;
    const failure = this.failed;
    await new Promise((resolve) => setTimeout(resolve, this.timeoutMs));
    if (this.failed !== failure) return this.failed === null;
    this.failed = null;
    const reading = this.reading;
    this.reading = false; // this question is not asked again
    try {
      if ((await this.info()).deviceId === this.known) { this.log('The charger answers again'); return true; }
      this.log('Another charger answers');
    } catch (e) { this.log(`Still no answer: ${(e as Error).message}`); }
    finally { this.reading = reading; }
    this.failed = failure;
    return false;
  }

  /** One request at a time: replies carry no number that says which request they belong to. */
  private exchange(pdu: number[], isReply: (r: Uint8Array) => boolean): Promise<Uint8Array> {
    const run = async () => {
      if (this.failed) throw this.failed;
      const report = new Uint8Array(REPORT_SIZE);
      report.set([pdu.length + 2, FRAME_TYPE, ...pdu]);
      for (const r of this.link.drain() || []) {
        if (r[1] === FRAME_TYPE) this.log(`A late or unasked answer was dropped before ${asked(pdu)}: ${head(r)}`);
      }
      const began = Date.now();
      try { await this.link.send(report); } catch (e) {
        this.log(`Could not send ${asked(pdu)}: ${(e as Error).message}`);
        this.failed = new Error(`The request could not be sent to the charger (${(e as Error).message})`);
        throw this.failed;
      }
      const end = began + this.timeoutMs;
      let other = 0; // reports that are no answers
      for (let left = this.timeoutMs; left > 0; left = end - Date.now()) {
        const r = await this.link.receive(left);
        if (!r) break;
        if (r.length < 4 || r[1] !== FRAME_TYPE) { other++; continue; } // log output for other software
        if (r[2] === (pdu[0]! | 0x80)) {
          this.log(`Refused (code ${r[3]}): ${asked(pdu)}`);
          throw new Error(`The charger refused a request (code ${r[3]})`);
        }
        if (r[2] === pdu[0] && isReply(r)) {
          if (Date.now() - began >= SLOW_MS) this.log(`Slow answer, ${Date.now() - began} ms: ${asked(pdu)}`);
          return r;
        }
        this.log(`An answer that does not fit ${asked(pdu)}: ${head(r)}`);
      }
      this.log(`No answer in ${this.timeoutMs} ms: ${asked(pdu)}${other ? ` (${other} other reports came)` : ''}`);
      // A late reply could be taken for the answer to a later request, so this connection is not used again.
      this.failed = new Error('The charger did not answer. Unplug the cable, plug it in and connect again');
      throw this.failed;
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  /** During a pull, sends an unanswered request again, twice at most. Only for what does no harm twice: reads and the memory selection. */
  private async again<T>(request: () => Promise<T>): Promise<T> {
    for (let left = 2; ; left--) {
      try { return await request(); } catch (e) {
        // A waiting Stop goes first: the connection is recovered for it, and the request is not sent again.
        // After the last try the connection is still recovered when a Stop needs it.
        if (!this.reading || this.usable || (!left && !this.waiting) || !(await this.recover()) || this.waiting || !left) throw e;
        this.log('Asking again');
      }
    }
  }

  private async read(fn: number, address: number, count: number): Promise<number[]> {
    const out: number[] = [];
    while (out.length < count) {
      const n = Math.min(MAX_READ, count - out.length);
      const at = address + out.length;
      const r = await this.again(() => this.exchange([fn, at >> 8, at & 0xff, 0, n], (x) => x[3] === n * 2 && x.length >= 4 + n * 2));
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
    if (values.length > MAX_WRITE || !mayWrite(address, values) || (address === GIVE_ORDER && (values[0] === RUN || values[0] === YES) && !this.runAllowed) || (address === GIVE_ORDER && values[0] === MODIFY && !this.modifyAllowed)) throw new Error(`Refused to write to 0x${address.toString(16)}`);
    await this.exchange([WRITE, address >> 8, address & 0xff, 0, values.length, values.length * 2, ...values.flatMap((v) => [v >> 8, v & 0xff])],
      (r) => r[3] === address >> 8 && r[4] === (address & 0xff) && r[6] === values.length);
  }

  private async selectMemory(slot: number): Promise<void> {
    if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_MEMORIES) throw new Error(`There is no memory ${slot}`);
    await this.again(() => this.write(SELECT_MEMORY, [slot]));
    const [now] = await this.read(READ_HOLDING, SELECT_MEMORY, 1);
    if (now !== slot) throw new Error(`The charger did not select memory ${slot}`);
  }

  async info(): Promise<UsbInfo> {
    const r = await this.read(READ_INPUT, 0, 11); // 1 to 6 are the serial number, which is not kept
    this.known ??= r[0]!;
    return { deviceId: r[0]!, model: chargerOf(r[0]!)?.name ?? null, firmware: r[7]!, hardware: r[8]!, systemBytes: r[9]!, memoryBytes: r[10]! };
  }

  /** `channel` is 1 or 2. */
  async channel(channel: number): Promise<ChannelStatus> {
    let r = await this.read(READ_INPUT, channel * 0x100, 58);
    // The charger now and then answers with its "no value" mark instead of a status.
    for (let i = 0; i < 3 && r[55] === 0x8000; i++) {
      this.log(`CH-${channel} gave no status`);
      r = await this.read(READ_INPUT, channel * 0x100, 58);
    }
    if (r[55] === 0x8000) throw new Error(`Channel ${channel} gave no status`);
    const cells = Array.from({ length: 16 }, (_, i) => i).filter((i) => r[11 + i]! > 0 && r[11 + i]! < 6000);
    const mOhm = (v: number) => (v === 0x8000 ? 0 : v / 10);
    const control = r[54] === 0x8000 ? null : r[54]!;
    const status = `status ${r[55]}, control ${control ?? 'none'}, error ${r[56]}, ${cells.length} cells`;
    if (status !== this.last[channel]) this.log(`CH-${channel} ${this.last[channel] = status} (${s16(r[4]!) / 100} A, ${r[6]! / 1000} V)`);
    return {
      run: r[55]!, error: r[56]!, inputV: r[5]! / 1000, outputV: r[6]! / 1000, currentA: s16(r[4]!) / 100,
      capacityMAh: ((r[8]! << 16) | r[7]!), internalC: s16(r[9]!) / 10, externalC: s16(r[10]!) / 10,
      cellsMV: cells.map((i) => r[11 + i]!), question: r[55] !== 0 && s16(r[4]!) === 0 ? r[57]! & 0xff : 0, // the high byte holds something else, also without a question
      timeS: ((r[1]! << 16) | r[0]!) / 1000, powerW: ((r[3]! << 16) | r[2]!) / 100,
      cellsMOhm: cells.map((i) => mOhm(r[35 + i]!)), packMOhm: mOhm(r[51]!), lineMOhm: mOhm(r[52]!),
      balancing: r.slice(27, 35).some((v) => v !== 0 && v !== 0x8000),
      // A byte for each cell, the low byte of register 27 first, as Data Explorer reads it. Not seen on a charger yet.
      cellsBalancing: cells.map((i) => { const v = r[27 + (i >> 1)]!; return v !== 0x8000 && ((i & 1 ? v >> 8 : v) & 0xff) !== 0; }), cycles: r[53] === 0x8000 ? 0 : r[53]!, control,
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
   * Plain register reads and the memory selection, for capture.ts. Nothing else runs meanwhile: a read or a selection
   * in the middle of a write could change what gets stored.
   */
  inspect<T>(work: (raw: RawAccess) => Promise<T>): Promise<T> {
    return this.alone(async () => {
      let open = true;
      const sent: Promise<unknown>[] = [];
      const allow = <R>(op: () => Promise<R>): Promise<R> => {
        if (!open) return Promise.reject(new Error('The inspection is over'));
        const result = op();
        sent.push(result.catch(() => {}));
        return result;
      };
      try {
        return await work({
          read: (fn, address, count) => allow(async () => {
            if (fn !== READ_HOLDING && fn !== READ_INPUT) throw new Error(`Function ${fn} does not read`);
            return this.read(fn, address, count);
          }),
          selectMemory: (slot) => allow(() => this.selectMemory(slot)),
        });
      } finally {
        open = false;
        await Promise.all(sent); // also what was not waited for: nothing else may start before it is done
      }
    });
  }

  /**
   * Stops a channel (1 or 2) and waits until its current is 0. The results stay on the charger. Nothing is sent when it
   * is not running, because a second stop would clear them; `starting` says that status 1 is a start under way. Any
   * error means that the channel may still be running.
   */
  async stopChannel(channel: number, starting = false): Promise<ChannelStatus> {
    if (channel === 1 || channel === 2) this.stops[channel]!++;
    return this.giveStop(channel, (c) => isReady(c) || hasFinished(c) || (isOpen(c) && !starting), (c) => isReady(c) || hasFinished(c) || isOpen(c), 'still runs', starting);
  }

  /** Clears the results of a stopped or finished channel, which makes it ready again. Refused while it runs. */
  async clearChannel(channel: number): Promise<ChannelStatus> {
    // The first stop may only close the message about the end.
    const closed = await this.giveStop(channel, (c) => !hasFinished(c), (c) => isReady(c) || isOpen(c), 'did not close the message about the end');
    if (isReady(closed)) return closed;
    return this.giveStop(channel, (c) => {
      if (!isReady(c) && !isOpen(c)) throw new Error(`Channel ${channel} is running, so nothing was cleared`);
      return isReady(c);
    }, isReady, 'did not go back to ready');
  }

  private async giveStop(channel: number, nothingToDo: (c: ChannelStatus) => boolean, done: (c: ChannelStatus) => boolean, otherwise: string, starting = false): Promise<ChannelStatus> {
    if (channel !== 1 && channel !== 2) throw new Error(`There is no channel ${channel}`);
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // Both channels may be stopped right after each other: wait for the first one instead of refusing.
    // A read under way may first have to wait out a missed answer and recover.
    this.waiting++;
    try {
      for (const end = Date.now() + this.settleMs + 1000 + 3 * this.timeoutMs; this.busy && Date.now() < end;) await pause(20);
    } finally { this.waiting--; }
    return this.alone(async () => {
      if (!this.mayUse(canStop, await this.info())) throw new Error('Stopping over USB is not supported for this charger or its firmware yet');
      let now = await this.channel(channel);
      // A start that was just given may not show yet.
      for (const end = Date.now() + this.settleMs / 2; starting && isReady(now) && Date.now() < end; now = await this.channel(channel)) await pause(Math.min(100, this.settleMs));
      if (nothingToDo(now)) return now;
      const [selected] = await this.read(READ_HOLDING, SELECT_CHANNEL, 1);
      await this.write(SELECT_CHANNEL, [channel - 1]);
      const [is] = await this.read(READ_HOLDING, SELECT_CHANNEL, 1);
      if (is !== channel - 1) throw new Error(`The charger did not select channel ${channel}`);
      await this.giveOrder(STOP);
      try {
        // A start under way shows no current for a second or two, so it is watched longer and stopped once more if it runs
        // after all. Not merely because the first stop does not show yet: a second one would then clear the results.
        const sure = Date.now() + (starting ? this.settleMs * 0.75 : 0);
        let again = starting;
        let stopped = false;
        for (let end = Date.now() + this.settleMs; ;) {
          const c = await this.channel(channel);
          if (done(c)) { stopped = true; if (Date.now() >= sure) return c; }
          else if (again && (stopped || Date.now() >= end)) { again = false; end = Date.now() + this.settleMs; await this.giveOrder(STOP); }
          else if (Date.now() >= end) throw new Error(`Channel ${channel} ${otherwise}`);
          await pause(Math.min(200, this.settleMs));
        }
      } finally {
        if (!this.failed && (selected === 0 || selected === 1)) await this.write(SELECT_CHANNEL, [selected]).catch(() => {});
      }
    });
  }

  private mayUse(can: (i: UsbInfo) => boolean, info: UsbInfo): boolean {
    return can(info) || (this.trial && canWrite(info));
  }

  /**
   * Starts a memory on a ready channel, then watches it for a while. Refused, with nothing started, unless the charger
   * holds exactly the list and the memory that were shown. When anything is not as it should be after the order, the
   * channel is stopped again and a StartError tells whether that worked. Stopping it meanwhile is not an error.
   */
  async startChannel({ channel, slot, program, list, memory, limits }: StartRequest): Promise<ChannelStatus> {
    if (channel !== 1 && channel !== 2) throw new Error(`There is no channel ${channel}`);
    const stops = this.stops[channel]!;
    let ordered = false;
    try {
      await this.alone(async () => {
        const info = await this.info();
        if (!this.mayUse(canStart, info)) throw new Error('Starting over USB is not supported for this charger or its firmware yet');
        const position = listed(list).indexOf(slot);
        if (position < 0) throw new Error('This memory is not in the list');
        const problem = startNumberProblem(info.deviceId, slot, position);
        if (problem) throw new Error(problem);
        const ready = async () => { if (!isReady(await this.channel(channel))) throw new Error(`Channel ${channel} is not ready`); };
        await ready();
        await this.assertList(list);
        await this.selectMemory(slot);
        const uncounted = (m: Uint8Array) => { const out = Uint8Array.from(m); out.fill(0, RUN_COUNTER, RUN_COUNTER + 2); return out; };
        if (!same(uncounted(await this.readBytes(MEMORY, MEMORY_BYTES)), uncounted(memory))) throw new Error('This memory was changed on the charger since it was read. Connect again to get the current version');
        const wanted = [PROGRAM_NUMBER[program], chargerOf(info.deviceId)?.usb?.startBy === 'position' ? position : slot, channel - 1];
        for (const [i, v] of wanted.entries()) await this.write(SELECT_PROGRAM + i, [v]);
        if (String(await this.read(READ_HOLDING, SELECT_PROGRAM, 3)) !== String(wanted)) throw new Error('The charger did not take the selection');
        await ready();
        if (this.stops[channel] !== stops) throw new Error('Stop was pressed');
        this.runAllowed = true;
        try { await this.giveOrder(RUN, () => { ordered = true; }); } finally { this.runAllowed = false; }
      });
      return await this.watchStart(channel, limits, () => this.stops[channel] !== stops);
    } catch (e) {
      if (!ordered) throw e;
      let stopped = false;
      if (!this.failed) { try { await this.stopChannel(channel, true); stopped = true; } catch { /* told by `stopped` */ } }
      throw new StartError((e as Error).message, stopped);
    }
  }

  /** The current rises slowly, so a start is watched well past the moment it begins. Others may use the charger meanwhile. */
  private async watchStart(channel: number, limits: Limits, stopping: () => boolean): Promise<ChannelStatus> {
    let ran = false;
    for (let end = Date.now() + this.settleMs * 5; ;) {
      const c = await this.channel(channel);
      if (stopping()) return c;
      if (isAsking(c)) end = Date.now() + this.settleMs * 5; // it begins only after the answer
      const wrong = beyond(limits, c);
      if (wrong) throw new Error(`Stopped because ${wrong}`);
      const runs = !isReady(c) && !isOpen(c) && !hasFinished(c);
      if ((ran && !runs) || hasFinished(c)) return c; // stopped on the charger, or done already
      ran ||= runs;
      if (Date.now() >= end) {
        if (!ran) throw new Error(`Channel ${channel} did not start. The charger's screen may say why`);
        return c;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(300, this.settleMs)));
    }
  }

  /** Answers the question that waits on the charger's screen. Refused when it is another one than `question`, which the person has seen. */
  async answerQuestion(channel: number, question: number, yes: boolean): Promise<ChannelStatus> {
    if (channel !== 1 && channel !== 2) throw new Error(`There is no channel ${channel}`);
    const stops = this.stops[channel]!;
    return this.alone(async () => {
      if (!this.mayUse(canStart, await this.info())) throw new Error('Answering over USB is not supported for this charger or its firmware yet');
      await this.write(SELECT_CHANNEL, [channel - 1]);
      const [is] = await this.read(READ_HOLDING, SELECT_CHANNEL, 1);
      if (is !== channel - 1) throw new Error(`The charger did not select channel ${channel}`);
      if (!question || (await this.channel(channel)).question !== question) throw new Error('The charger no longer asks this');
      if (this.stops[channel] !== stops) throw new Error('Stop was pressed');
      this.runAllowed = yes;
      try { await this.giveOrder(yes ? YES : NO); } finally { this.runAllowed = false; }
      for (const end = Date.now() + this.settleMs; ;) {
        const c = await this.channel(channel);
        if (c.question !== question) return c;
        if (Date.now() >= end) throw new Error('The charger still asks. Answer it there');
        await new Promise((resolve) => setTimeout(resolve, Math.min(100, this.settleMs)));
      }
    });
  }

  /**
   * Changes the current of a running charge or discharge, never above `maxA`, and the voltage a discharge ends at.
   * Junsi's document names order 2 and its two registers but not their units, so nothing is changed unless the charger
   * reports the current limit and the voltage that are expected. `followed`: the measured current is at the new value.
   * A StartError means that the order was given and then something was wrong, so the channel was stopped.
   */
  async changeLimits({ channel, program, from, to, maxA, fromMV, toMV, floorMV, ceilingMV, cells, minV, maxV }: ModifyRequest): Promise<{ status: ChannelStatus; followed: boolean }> {
    if (channel !== 1 && channel !== 2) throw new Error(`There is no channel ${channel}`);
    if (!(to >= 0.05 && to <= maxA)) throw new Error(`The current must be from 0.05 to ${maxA} A`);
    const discharge = program === 'discharge';
    if (!discharge && toMV !== fromMV) throw new Error('The voltage of a charge is not changed from here');
    if (discharge && !(Number.isInteger(toMV) && toMV >= floorMV && toMV <= ceilingMV)) throw new Error(`Each cell must be discharged to ${floorMV / 1000} to ${ceilingMV / 1000} V`);
    const running = discharge ? 13 : 7;
    const stops = this.stops[channel]!;
    const stopping = () => this.stops[channel] !== stops;
    // Both directions of a change stay below the higher of the two.
    const higher = Math.max(from, to);
    const limits: Limits = { chargeA: discharge ? 0 : higher, dischargeA: discharge ? higher : 0, maxV };
    const wrongWith = (c: ChannelStatus) => beyond(limits, c) ?? (c.outputV < minV ? `the voltage is down to ${c.outputV.toFixed(2)} V` : null);
    const amperes = (c: ChannelStatus) => (discharge ? -c.currentA : c.currentA);
    let ordered = false;
    try {
      await this.alone(async () => {
        if (!this.mayUse(canStart, await this.info())) throw new Error('Changing the current is not supported for this charger or its firmware yet');
        const stillRunning = async () => {
          const c = await this.channel(channel);
          if (c.run !== running || amperes(c) <= 0 || isAsking(c)) throw new Error(`Channel ${channel} is not ${discharge ? 'discharging' : 'charging'}`);
          const wrong = wrongWith(c);
          if (wrong) throw new Error(`Nothing was changed, but ${wrong}. Check the charger`);
        };
        await stillRunning();
        const [selected] = await this.read(READ_HOLDING, SELECT_CHANNEL, 1);
        await this.write(SELECT_CHANNEL, [channel - 1]);
        try {
          const [is] = await this.read(READ_HOLDING, SELECT_CHANNEL, 1);
          if (is !== channel - 1) throw new Error(`The charger did not select channel ${channel}`);
          const [amps, volts] = await this.read(READ_HOLDING, LIMITS, 2);
          this.log(`CH-${channel} limits on the charger: current ${amps}, voltage ${volts}. Expected ${from} A and ${fromMV} mV x ${cells}`);
          const unit = [100, 1000].find((u) => amps === Math.round(from * u));
          // The voltage register holds it for one cell or for the pack, and is written in the same form.
          const series = volts === fromMV ? 1 : volts === fromMV * cells ? cells : 0;
          if (!unit || !series) {
            throw new Error(`The charger reports limits that are not understood (current ${amps}, voltage ${volts}), so nothing was changed. Please save the USB debug log and report it`);
          }
          const wanted = [Math.round(to * unit), toMV * series];
          try {
            await this.write(LIMITS, wanted);
            if (String(await this.read(READ_HOLDING, LIMITS, 2)) !== String(wanted)) throw new Error('The charger did not take the new limits');
            await stillRunning();
            if (stopping()) throw new Error('Stop was pressed');
            this.modifyAllowed = true;
            try { await this.giveOrder(MODIFY, () => { ordered = true; }); } finally { this.modifyAllowed = false; }
          } catch (e) {
            // Without the order the old limits still run, so the registers are put back to say so.
            if (ordered) throw e;
            const back = !this.failed && await this.write(LIMITS, [amps!, volts!]).then(() => true, () => false);
            if (back) throw e;
            throw new Error(`${(e as Error).message}. The limits on the charger could not be put back, so the next change may be refused`);
          }
        } finally {
          if (!this.failed && (selected === 0 || selected === 1)) await this.write(SELECT_CHANNEL, [selected]).catch(() => {});
        }
      });
      // Watched outside alone(), so that a Stop does not have to wait.
      const followed = (c: ChannelStatus) => Math.abs(amperes(c) - to) <= 0.05 + to * 0.02;
      for (let end = Date.now() + this.settleMs * 3; ;) {
        const c = await this.channel(channel);
        if (stopping()) return { status: c, followed: false };
        const wrong = wrongWith(c);
        if (wrong) throw new Error(`Stopped because ${wrong}`);
        if (c.run !== running) return { status: c, followed: false }; // it ended, or was stopped on the charger
        // Watched to the end also after it followed: something may still go wrong.
        if (Date.now() >= end) return { status: c, followed: followed(c) };
        await new Promise((resolve) => setTimeout(resolve, Math.min(300, this.settleMs)));
      }
    } catch (e) {
      if (!ordered) throw e;
      let stopped = false;
      if (!this.failed) { try { await this.stopChannel(channel); stopped = true; } catch { /* told by `stopped` */ } }
      throw new StartError((e as Error).message, stopped);
    }
  }

  private async giveOrder(order: number, ordering: () => void = () => {}): Promise<void> {
    await this.write(ORDER_LOCK, [UNLOCK]);
    ordering();
    try { await this.write(GIVE_ORDER, [order]); } finally { if (!this.failed) await this.write(ORDER_LOCK, [LOCK]); }
  }

  /**
   * Reads all settings and memories. It selects each memory in turn, so it is refused unless both channels are ready.
   * With `running` it also reads while one runs, where that is allowed, and stops that channel if it is disturbed.
   */
  async pull(progress: (done: number, total: number) => void = () => {}, running = false): Promise<UsbSnapshot> {
    const odd: number[] = [];
    try {
      return await this.alone(async () => {
        this.reading = true;
        try { return await this.pullAll(progress, running, odd); } finally { this.reading = false; }
      });
    } catch (e) {
      if (!odd.length || this.failed) throw e;
      const n = odd[0]!;
      const stopped = await this.stopChannel(n).then(() => true, () => false);
      throw new Error(`${(e as Error).message}. ${stopped ? `CH-${n} was stopped` : `CH-${n} may be running. Stop it with the button on the charger`}`);
    }
  }

  private async pullAll(progress: (done: number, total: number) => void, running: boolean, odd: number[]): Promise<UsbSnapshot> {
    const info = await this.info();
    if (!info.model) throw new Error(`This model (ID ${info.deviceId}) is not known yet, so only its ID was read. USB works with: ${CHARGERS.filter((c) => c.usb).map((c) => c.name).join(', ')}`);
    if (info.systemBytes !== SYSTEM_BYTES || info.memoryBytes !== MEMORY_BYTES) {
      throw new Error(`This ${info.model} (firmware ${firmwareText(info.firmware)}) stores its memories in another layout`);
    }
    if (!running || !this.mayUse(canReadRunning, info)) await this.assertIdle();
    const stops = String(this.stops);
    let last = [await this.channel(1), await this.channel(2)];
    const watch = async () => {
      if (String(this.stops) !== stops) throw new Error('Stop was pressed');
      if (last.every(isReady)) return;
      const now = [await this.channel(1), await this.channel(2)];
      const i = now.findIndex((c, k) => disturbed(last[k]!, c));
      if (i >= 0) { odd.push(i + 1); throw new Error(`CH-${i + 1} changed while the memories were read`); }
      last = now;
    };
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
        await watch();
      }
    } finally {
      // Back to the memory that was selected; when the connection is gone there is nothing left to restore it on.
      // A waiting Stop does not wait for this, which could take another missed answer and recovery.
      if (!this.failed && !this.waiting) await this.selectMemory(selected!);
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
