// Records what a charger answers over USB, to add support for a model the editor does not know yet. Browser-safe.
//
// Unlike pull(), nothing here assumes a model or a layout: whatever cannot be read is noted and the rest goes on.
// The only write is "Select MEMORY" (0x8001), which stores nothing and is put back. The serial number is left out.
// A DX8 once froze while memories were selected and its screen was used, so the page asks to leave the charger alone.

import { MAX_MEMORIES, NAME_END, NAME_OFFSET, validOrder } from './bak.ts';
import { MEMORY_BYTES, SYSTEM_BYTES, type RawAccess, type UsbCharger } from './usb.ts';

const CHANNEL_REGISTERS = 58;
const WHOLE_BLOCK = 0x100; // a channel's block, of which only the start above is known
const READ_HOLDING = 3;
const READ_INPUT = 4;
const CHUNK = 30; // registers in one report
const LARGEST = 1024; // bytes; a block size beyond this is not believed
const BUILT_IN_SLOTS = 8; // read when the list cannot be understood

export interface Capture {
  format: 'icharger-usb-capture';
  formatVersion: 1;
  appVersion: string;
  created: string;
  /** Input registers 0 and 7 to 10. 1 to 6 are the serial number. */
  info: { deviceId: number; firmware: number | null; hardware: number | null; systemBytes: number | null; memoryBytes: number | null } | null;
  channels: (number[] | null)[]; // the 58 live registers of channel 1 and 2
  /** All of each channel's block, read at one time, to find values that are not known yet. */
  blocks?: (number[] | null)[];
  selected: number | null;
  setup: string | null; // blocks as hex, low byte first, as in a .bak
  list: string | null;
  memories: { slot: number; data: string }[];
  problems: string[]; // what could not be read, and why
}

const toHex = (b: Uint8Array) => Array.from(b, (v) => v.toString(16).padStart(2, '0')).join('');
const fromHex = (s: string) => Uint8Array.from({ length: s.length / 2 }, (_, i) => parseInt(s.slice(2 * i, 2 * i + 2), 16));

export function captureCharger(usb: UsbCharger, appVersion: string, created: string, progress: (text: string) => void = () => {}): Promise<Capture> {
  return usb.inspect((raw) => record(usb, raw, appVersion, created, progress));
}

async function record(usb: UsbCharger, raw: RawAccess, appVersion: string, created: string, progress: (text: string) => void): Promise<Capture> {
  const capture: Capture = {
    format: 'icharger-usb-capture', formatVersion: 1, appVersion, created,
    info: null, channels: [null, null], selected: null, setup: null, list: null, memories: [], problems: [],
  };
  const note = (what: string, e: unknown) => { capture.problems.push(`${what}: ${e instanceof Error ? e.message : String(e)}`); };

  /** A block of holding registers as bytes. What arrived before a refusal is kept. */
  const block = async (what: string, address: number, length: number): Promise<Uint8Array | null> => {
    const regs: number[] = [];
    const total = Math.ceil(length / 2);
    try {
      while (usb.usable && regs.length < total) regs.push(...await raw.read(READ_HOLDING, address + regs.length, Math.min(CHUNK, total - regs.length)));
    } catch (e) { note(what, e); }
    return regs.length ? Uint8Array.from(regs.flatMap((v) => [v & 0xff, v >> 8])).subarray(0, length) : null; // an odd length ends inside a register
  };

  progress('Reading the model\u2026');
  const rest = (r: number[]) => ({ firmware: r[0]!, hardware: r[1]!, systemBytes: r[2]!, memoryBytes: r[3]! });
  const id = (deviceId: number) => ({ deviceId, firmware: null, hardware: null, systemBytes: null, memoryBytes: null });
  try {
    try {
      capture.info = id((await raw.read(READ_INPUT, 0, 1))[0]!); // kept even when the rest cannot be read
      capture.info = { ...capture.info, ...rest(await raw.read(READ_INPUT, 7, 4)) };
    } catch (e) {
      if (!usb.usable) throw e;
      const all = await raw.read(READ_INPUT, 0, 11); // should it only answer from the start: the serial number is dropped
      capture.info = { ...id(all[0]!), ...rest(all.slice(7)) };
    }
  } catch (e) { note('Model', e); }
  if (!usb.usable) return capture;

  /** The live registers of a channel. What arrived before a refusal is kept: a missing status reads as not ready. */
  const channel = async (n: number): Promise<number[] | null> => {
    let regs: number[] = [];
    try {
      // The charger now and then answers with its "no value" mark instead of a status. All of it is read again then,
      // so that the current is as new as the status.
      for (let i = 0; i < 4 && (i === 0 || regs[55] === 0x8000); i++) {
        regs = [];
        while (regs.length < CHANNEL_REGISTERS) regs.push(...await raw.read(READ_INPUT, n * 0x100 + regs.length, Math.min(CHUNK, CHANNEL_REGISTERS - regs.length)));
      }
    } catch (e) { note(`Channel ${n}`, e); }
    return regs.length ? regs : null;
  };
  for (const n of [1, 2]) capture.channels[n - 1] = await channel(n);

  // Read right away, so that a photo of the screen taken now shows the same moment. A charger that refuses the registers
  // past the known ones leaves the rest of the capture to be read all the same.
  capture.blocks = [null, null];
  for (const n of [1, 2]) {
    const regs: number[] = [];
    try {
      while (usb.usable && regs.length < WHOLE_BLOCK) regs.push(...await raw.read(READ_INPUT, n * 0x100 + regs.length, Math.min(CHUNK, WHOLE_BLOCK - regs.length)));
    } catch (e) { note(`Channel ${n} past register ${regs.length}`, e); }
    capture.blocks[n - 1] = regs.length ? regs : null;
  }
  if (!usb.usable) return capture;

  // 55 is the run status, 0 = ready, and 4 the current: both, as in live.ts.
  const idle = (r: number[] | null) => !!r && r[55] === 0 && r[4] === 0;

  const size = (reported: number | null | undefined, usual: number, what: string) => {
    if (reported != null && reported > 0 && reported <= LARGEST) return reported;
    note(what, `the charger reports a size of ${reported ?? 'nothing'}, so ${usual} bytes were read`);
    return usual;
  };
  progress('Reading the charger setup\u2026');
  const setup = await block('Charger setup', 0x8400, size(capture.info?.systemBytes, SYSTEM_BYTES, 'Charger setup size'));
  capture.setup = setup && toHex(setup);
  const list = await block('Memory list', 0x8800, 2 + MAX_MEMORIES);
  capture.list = list && toHex(list);

  // Selecting a memory is the one write, so not while a channel may be working.
  if (!capture.channels.every(idle)) {
    note('Memories', 'skipped, because a channel did not read as ready. Stop both channels, go to the main screen and try again');
    return capture;
  }
  try {
    [capture.selected = null] = await raw.read(READ_HOLDING, 0x8001, 1);
  } catch (e) { note('Memories', e); }
  if (capture.selected === null || capture.selected >= MAX_MEMORIES) {
    if (capture.selected !== null) note('Memories', `skipped, the selected memory reads as ${capture.selected}`);
    return capture;
  }

  let slots = list ? Array.from(list.subarray(2, 2 + list[0]!)) : [];
  if (!slots.length || list![0]! > MAX_MEMORIES || !validOrder(slots)) {
    note('Memory list', `not understood, so only the first ${BUILT_IN_SLOTS} memories were tried`);
    slots = Array.from({ length: BUILT_IN_SLOTS }, (_, i) => i);
  } else if (slots.length < list![0]!) {
    note('Memory list', `only ${slots.length} of its ${list![0]} entries arrived, so only those were tried`);
  }
  const length = size(capture.info?.memoryBytes, MEMORY_BYTES, 'Memory size');
  let asked = false; // a selection was sent, so the earlier one has to be put back
  const bothIdle = async () => idle(await channel(1)) && idle(await channel(2));
  try {
    for (const [n, slot] of slots.sort((a, b) => a - b).entries()) {
      if (!usb.usable) break;
      progress(`Reading memory ${n + 1} of ${slots.length}\u2026`);
      try {
        // Someone may start a program on the charger meanwhile: then no further memory is selected.
        if (!await bothIdle()) {
          note('Memories', 'stopped, because a channel is no longer ready. Stop both channels, go to the main screen and try again');
          break;
        }
        asked = true;
        await raw.selectMemory(slot);
      } catch (e) { note(`Memory ${slot}`, e); continue; }
      const data = await block(`Memory ${slot}`, 0x8c00, length);
      if (data) capture.memories.push({ slot, data: toHex(data) });
    }
  } finally {
    if (asked) {
      const left = (why: string) => note('Selecting the earlier memory again', `${why}, so the charger may now have another memory selected (before, it was slot ${capture.selected})`);
      try {
        if (!usb.usable) left('the charger stopped answering');
        else if (!await bothIdle()) left('a channel is no longer ready');
        else await raw.selectMemory(capture.selected);
      } catch (e) { left(e instanceof Error ? e.message : String(e)); }
    }
  }
  return capture;
}

/** The names in the capture, to show what the file holds before it is sent. Assumes the name is where a .bak has it. */
export function capturedNames(capture: Capture): string[] {
  return capture.memories.map(({ data }) => {
    const b = fromHex(data).subarray(NAME_OFFSET, NAME_END);
    const from = b[0] === 0 ? 1 : 0; // the charger drops the first letter of some names
    const end = b.indexOf(0, from);
    return String.fromCharCode(...b.subarray(from, end < 0 ? b.length : end)).replace(/[^\x20-\x7e]/g, '?');
  });
}
