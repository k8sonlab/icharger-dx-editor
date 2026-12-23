// Reading a charger over USB (Modbus inside 64-byte HID reports). Browser-safe, no Node-only APIs.
// Frame layout and addresses come from Junsi's "iCharger MODBUS Protocol (V2.1)"; see docs/usb.md.
//
// Nothing here can change a setting: the only write is "Select MEMORY", which picks the memory that the
// next read returns. There is deliberately no general write function.

import { FILE_SIZE, ORDER_OFFSET, RECORDS_OFFSET, RECORD_SIZE, MAX_MEMORIES, parseBak, type Bak } from './bak.ts';
import { layoutProblems } from './review.ts';

export const USB_VENDOR = 0x0483;
export const USB_PRODUCT = 0x5751; // shared by several models, so the model is read from the charger

export const REPORT_SIZE = 64;
const FRAME_TYPE = 0x30;
const READ_HOLDING = 3;
const READ_INPUT = 4;
const WRITE = 0x10;
const MAX_READ = 30; // registers in one report

const SYSTEM = 0x8400;
const ORDER = 0x8800;
const MEMORY = 0x8c00;
const SELECT_MEMORY = 0x8001;

const SYSTEM_BYTES = 0xb4; // the block at 0x0200 of a .bak
const ORDER_BYTES = 2 + MAX_MEMORIES; // the table at 0x0A00
export const MEMORY_BYTES = 0xc0; // the first part of a 256-byte record; the rest is 0xFF in a .bak

const SYSTEM_OFFSET = 0x0200;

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
  memories: Uint8Array[]; // by slot
}

export interface ChannelStatus {
  run: number; // 0 = ready; the other codes are not documented
  error: number;
  inputV: number;
  outputV: number;
  currentA: number; // negative while discharging
  capacityMAh: number;
  internalC: number;
  externalC: number;
  cellsMV: number[]; // only the cells that are connected
}

/** Device ID -> model. Only models read from a real charger belong here. */
const MODELS: ReadonlyMap<number, string> = new Map([[0xa6, 'DX8']]);

/** 1109 is shown as 1.19 on the charger. */
export const firmwareText = (v: number) => `${Math.floor(v / 1000)}.${Math.floor((v % 1000) / 100)}${v % 100}`;

const s16 = (v: number) => (v >= 0x8000 ? v - 0x10000 : v);

export class UsbCharger {
  private queue: Promise<unknown> = Promise.resolve();
  private failed: Error | null = null;
  private readonly link: HidLink;
  private readonly timeoutMs: number;

  constructor(link: HidLink, timeoutMs = 1500) {
    this.link = link;
    this.timeoutMs = timeoutMs;
  }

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

  private async selectMemory(slot: number): Promise<void> {
    await this.exchange([WRITE, SELECT_MEMORY >> 8, SELECT_MEMORY & 0xff, 0, 1, 2, slot >> 8, slot & 0xff],
      (r) => r[3] === SELECT_MEMORY >> 8 && r[4] === (SELECT_MEMORY & 0xff));
    const [now] = await this.read(READ_HOLDING, SELECT_MEMORY, 1);
    if (now !== slot) throw new Error(`The charger did not select memory ${slot}`);
  }

  async info(): Promise<UsbInfo> {
    const r = await this.read(READ_INPUT, 0, 11); // 1 to 6 are the serial number, which is not kept
    return { deviceId: r[0]!, model: MODELS.get(r[0]!) ?? null, firmware: r[7]!, hardware: r[8]!, systemBytes: r[9]!, memoryBytes: r[10]! };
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
      cellsMV: r.slice(11, 19).filter((v) => v > 0 && v < 6000),
    };
  }

  /** Reads all settings and memories. Refused unless both channels are ready, because it selects each memory in turn. */
  async pull(progress: (done: number, total: number) => void = () => {}): Promise<UsbSnapshot> {
    const info = await this.info();
    if (!info.model) throw new Error(`This model (ID ${info.deviceId}) is not known yet, so only its ID was read`);
    if (info.systemBytes !== SYSTEM_BYTES || info.memoryBytes !== MEMORY_BYTES) {
      throw new Error(`This ${info.model} (firmware ${firmwareText(info.firmware)}) stores its memories in another layout`);
    }
    for (const n of [1, 2]) {
      const c = await this.channel(n);
      if (c.run !== 0 || c.currentA !== 0) throw new Error(`Channel ${n} is in use. Stop it and go back to the main screen of the charger first`);
    }
    const system = await this.readBytes(SYSTEM, SYSTEM_BYTES);
    const order = await this.readBytes(ORDER, ORDER_BYTES);
    const count = order[0]!;
    if (count > MAX_MEMORIES) throw new Error(`The charger reports ${count} memories, more than it can hold`);
    const [selected] = await this.read(READ_HOLDING, SELECT_MEMORY, 1);
    const memories: Uint8Array[] = [];
    try {
      for (let slot = 0; slot < count; slot++) {
        progress(slot, count);
        await this.selectMemory(slot);
        memories.push(await this.readBytes(MEMORY, MEMORY_BYTES));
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
}

export const modelOf = (s: UsbSnapshot) => MODELS.get(s.deviceId) ?? 'Unknown charger';

/**
 * The snapshot laid out like a .bak, so that the same forms and checks can show it. It is NOT a backup file:
 * the header cannot be read over USB and stays 0xFF, so the editor treats it as view only.
 */
export function snapshotToBak(s: UsbSnapshot): Bak {
  const bytes = new Uint8Array(FILE_SIZE).fill(0xff);
  bytes.set(s.system, SYSTEM_OFFSET);
  bytes.set(s.order, ORDER_OFFSET);
  s.memories.forEach((m, slot) => bytes.set(m, RECORDS_OFFSET + slot * RECORD_SIZE));
  const bak = parseBak(bytes);
  if (bak.recordCount !== s.memories.length) throw new Error('The memory list does not match the number of memories');
  const problems = layoutProblems(bak);
  if (problems.length) throw new Error(problems.join(' '));
  return bak;
}

// ---------- USB backup file ----------
const FORMAT = 'icharger-usb-backup';
const FORMAT_VERSION = 1;
const toHex = (b: Uint8Array) => Array.from(b, (v) => v.toString(16).padStart(2, '0')).join('');

function fromHex(v: unknown, length: number, what: string): Uint8Array {
  if (typeof v !== 'string' || v.length !== length * 2 || !/^[0-9a-f]*$/.test(v)) throw new Error(`The backup is damaged: ${what}`);
  return Uint8Array.from({ length }, (_, i) => parseInt(v.slice(2 * i, 2 * i + 2), 16));
}

export function exportSnapshot(s: UsbSnapshot, appVersion: string, created: string): string {
  return JSON.stringify({
    format: FORMAT, formatVersion: FORMAT_VERSION, appVersion, created, charger: modelOf(s),
    deviceId: s.deviceId, firmware: s.firmware, hardware: s.hardware,
    system: toHex(s.system), order: toHex(s.order), memories: s.memories.map(toHex),
  }, null, 2) + '\n';
}

export function importSnapshot(text: string): UsbSnapshot {
  let d: Record<string, unknown>;
  try { d = JSON.parse(text) as Record<string, unknown>; } catch { throw new Error('This is not a JSON file'); }
  if (d?.['format'] !== FORMAT) throw new Error('This is not a USB backup of this editor');
  if (d['formatVersion'] !== FORMAT_VERSION) throw new Error('This USB backup was made by a newer version of the editor');
  const num = (key: string) => {
    const v = d[key];
    if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 0xffff) throw new Error(`The backup is damaged: ${key}`);
    return v as number;
  };
  if (!Array.isArray(d['memories']) || d['memories'].length > MAX_MEMORIES) throw new Error('The backup is damaged: memories');
  const s: UsbSnapshot = {
    deviceId: num('deviceId'), firmware: num('firmware'), hardware: num('hardware'),
    system: fromHex(d['system'], SYSTEM_BYTES, 'system'), order: fromHex(d['order'], ORDER_BYTES, 'order'),
    memories: d['memories'].map((m, i) => fromHex(m, MEMORY_BYTES, `memory ${i}`)),
  };
  if (!MODELS.has(s.deviceId)) throw new Error('This USB backup is from a charger this editor does not know');
  snapshotToBak(s);
  return s;
}
