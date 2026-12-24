// Core parser/editor for DX8 .bak files. No Node-only APIs here (no fs),
// so this module can be reused unchanged in a browser GUI.

import { BATTERY_TYPES, BATTERY_TYPE_OFFSET, EXTRA_CHOICE, VOLTAGES, appliesTo, fieldFor, FIELDS, FIELD_BY_KEY, valueProblem, type BatteryType, type FieldDef, formatValue } from './fields.ts';
import { detectCharger, type Charger } from './chargers.ts';
import { systemProblem, systemSize } from './system.ts';
export { EXTRA_CHOICE };

export const FILE_SIZE = 0x5a00;
export const ORDER_OFFSET = 0x0a00;
export const RECORDS_OFFSET = 0x1200;
export const RECORD_SIZE = 0x100;
export const MAX_MEMORIES = 64; // 10 built-in + 54 custom, per the DX8 manual
export const USER_MARKER = 0x55aa; // stored as bytes AA 55, read little-endian

export const NAME_OFFSET = 0x02;
export const NAME_END = 0x28; // exclusive; the capacity field starts here
const NAME_LIMIT = 0x1f; // exclusive; a 29-char name from +0x02 ends at +0x1E, +0x1F stays 0

export interface MemoryRecord {
  slot: number; // physical position in the file (0-based)
  offset: number; // absolute file offset of the record
  marker: number;
  builtIn: boolean;
  name: string; // display name; may start with a guessed 'L' (see getDisplayName)
  nameGuessed: boolean;
}

export interface Bak {
  bytes: Uint8Array; // private copy; mutated only through the setters below
  recordCount: number; // memories in the list
  order: number[]; // their slots in display order. Deleting a memory on the charger leaves its slot out, so there can be gaps
  warnings: string[];
  charger: Charger;
}

/** `charger` is for bytes that did not come from a file, so that the header cannot tell the model. */
export function parseBak(input: Uint8Array, charger?: Charger): Bak {
  const bytes = Uint8Array.from(input);
  const warnings: string[] = [];
  if (bytes.length !== FILE_SIZE) {
    warnings.push(`Unexpected file size ${bytes.length} (expected ${FILE_SIZE}). Layout may differ.`);
  }
  if (bytes.length < ORDER_OFFSET + 2) throw new Error('File too small to be a DX8 backup');
  const recordCount = bytes[ORDER_OFFSET]!;
  if (recordCount > MAX_MEMORIES) throw new Error(`Record count ${recordCount} exceeds ${MAX_MEMORIES}`);
  if (RECORDS_OFFSET + recordCount * RECORD_SIZE > bytes.length) {
    throw new Error('Record area runs past end of file');
  }
  const order = Array.from(bytes.subarray(ORDER_OFFSET + 2, ORDER_OFFSET + 2 + recordCount));
  if (!validOrder(order)) warnings.push('Order table names a memory twice, or one that cannot exist');
  return { bytes, recordCount, order, warnings, charger: charger ?? detectCharger(bytes) };
}

/**
 * The charger's serial number, as the header of a backup file holds it: 10 ASCII digits and then a zero byte.
 * Null when there is none, as in the 406 Duo and 4010 Duo files seen so far and in bytes read over USB.
 */
export function serialNumber(bytes: Uint8Array): string | null {
  const text = String.fromCharCode(...bytes.subarray(0x10, 0x1a));
  return /^[0-9]{10}$/.test(text) && bytes[0x1a] === 0 ? text : null;
}

/** Every slot once, and none beyond what the charger holds. */
export function validOrder(order: readonly number[]): boolean {
  return new Set(order).size === order.length && order.every((s) => s < MAX_MEMORIES);
}

export const hasMemory = (bak: Bak, slot: number): boolean => bak.order.includes(slot);

export function recordOffset(slot: number): number {
  return RECORDS_OFFSET + slot * RECORD_SIZE;
}

function assertSlot(bak: Bak, slot: number): void {
  if (!hasMemory(bak, slot) || slot >= MAX_MEMORIES) throw new Error(`Slot ${slot} out of range: there is no memory in it`);
}

/** Every writer calls this: a view-only file is never changed. */
function assertEditable(bak: Bak): void {
  if (bak.charger.viewOnly) throw new Error(`This ${bak.charger.name} backup is from a firmware the tool has not seen, so it can be viewed but not changed`);
}

function nameStart(bak: Bak, slot: number): number {
  // Quirk: user-saved records often have 0x00 in the first name byte (the leading "L" is lost).
  return bak.bytes[recordOffset(slot) + 2] === 0 ? 3 : 2;
}

export function getName(bak: Bak, slot: number): string {
  assertSlot(bak, slot);
  const base = recordOffset(slot);
  let s = '';
  for (let i = nameStart(bak, slot); i < NAME_END; i++) {
    const c = bak.bytes[base + i]!;
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s;
}

// The charger's backup drops the first letter of many short user names: the byte is 0x00
// and the real letter is not stored anywhere (e.g. "LiPo_1.2Ah" is saved as "iPo_1.2Ah").
// For display only, names that then start with the tail of a lithium type get the missing 'L' back.
// This never changes file bytes: setName() and the CSV import only write names the user edited.
const LOST_LETTERS = [['iPo', 'L'], ['iIo', 'L'], ['iFe', 'L'], ['iHV', 'L'], ['ower', 'P']] as const;
const lostLetter = (stored: string) => LOST_LETTERS.find(([tail]) => stored.startsWith(tail))?.[1];

export function getDisplayName(bak: Bak, slot: number): { name: string; guessed: boolean } {
  const stored = getName(bak, slot);
  const lost = bak.bytes[recordOffset(slot) + 2] === 0;
  const letter = lost && lostLetter(stored);
  if (letter) return { name: letter + stored, guessed: true };
  return { name: stored, guessed: false };
}

/** Whether an imported name leaves the memory's name alone. Older exports hold the stored spelling, without the guess. */
export function isSameName(bak: Bak, slot: number, name: string): boolean {
  return name === getDisplayName(bak, slot).name || name === getName(bak, slot);
}

export const NAME_MAX = NAME_LIMIT - NAME_OFFSET;

/**
 * Renames a memory. If the first letter was lost (0x00) and only shown as a guess, a new name that
 * still starts with that letter keeps that byte as it is, which is what the charger does when renaming such a
 * memory. Any other name is written in full from the start of the name area.
 */
export function setName(bak: Bak, slot: number, name: string): void {
  assertEditable(bak);
  assertSlot(bak, slot);
  if (!/^[\x20-\x7e]+$/.test(name)) throw new Error('Name must be printable ASCII and not empty');
  if (name.length > NAME_MAX) throw new Error(`Name longer than ${NAME_MAX} characters`);
  const start = recordOffset(slot) + NAME_OFFSET;
  const keepLost = getDisplayName(bak, slot).guessed && name[0] === lostLetter(name.slice(1));
  bak.bytes.fill(0, start, recordOffset(slot) + NAME_END);
  for (let i = keepLost ? 1 : 0; i < name.length; i++) bak.bytes[start + i] = name.charCodeAt(i);
}

export const isBuiltIn = (bak: Bak, slot: number): boolean => (bak.bytes[recordOffset(slot)]! | (bak.bytes[recordOffset(slot) + 1]! << 8)) !== USER_MARKER;

/** The memories by slot. With gaps, a memory's place in this array is not its slot. */
export function listRecords(bak: Bak): MemoryRecord[] {
  const out: MemoryRecord[] = [];
  for (const slot of [...new Set(bak.order)].filter((s) => s < MAX_MEMORIES).sort((a, b) => a - b)) {
    const offset = recordOffset(slot);
    const marker = bak.bytes[offset]! | (bak.bytes[offset + 1]! << 8);
    const { name, guessed } = getDisplayName(bak, slot);
    out.push({ slot, offset, marker, builtIn: marker !== USER_MARKER, name, nameGuessed: guessed });
  }
  return out;
}

function readRaw(bytes: Uint8Array, abs: number, kind: FieldDef['kind']): number {
  switch (kind) {
    case 'u32': return (bytes[abs]! | (bytes[abs + 1]! << 8) | (bytes[abs + 2]! << 16) | (bytes[abs + 3]! << 24)) >>> 0;
    case 'u16': return bytes[abs]! | (bytes[abs + 1]! << 8);
    case 'u8': return bytes[abs]!;
  }
}

function writeRaw(bytes: Uint8Array, abs: number, kind: FieldDef['kind'], raw: number): void {
  switch (kind) {
    case 'u32': bytes[abs] = raw & 0xff; bytes[abs + 1] = (raw >>> 8) & 0xff; bytes[abs + 2] = (raw >>> 16) & 0xff; bytes[abs + 3] = (raw >>> 24) & 0xff; break;
    case 'u16': bytes[abs] = raw & 0xff; bytes[abs + 1] = (raw >> 8) & 0xff; break;
    case 'u8': bytes[abs] = raw & 0xff; break;
  }
}

export function getField(bak: Bak, slot: number, def: FieldDef): number {
  // The type is stored differently per charger; callers always get the number that goes with its name.
  if (def.key === 'battery_type') {
    const index = (BATTERY_TYPES as readonly string[]).indexOf(batteryType(bak, slot));
    if (index >= 0) return index;
    // A type this charger does not have must not read as one of the known numbers (8 would be Pb).
    const raw = bak.bytes[recordOffset(slot) + BATTERY_TYPE_OFFSET]!;
    return raw < BATTERY_TYPES.length ? BATTERY_TYPES.length + raw : raw;
  }
  const { offset, kind } = fieldFor(def, batteryType(bak, slot), bak.charger);
  const raw = readRaw(bak.bytes, recordOffset(slot) + offset, kind);
  if (def.bit !== undefined) return (raw >> def.bit) & 1;
  return Math.round(raw * def.scale * 1e6) / 1e6;
}

export function batteryType(bak: Bak, slot: number): string {
  assertSlot(bak, slot);
  const t = bak.bytes[recordOffset(slot) + BATTERY_TYPE_OFFSET]!;
  return bak.charger.types[t] ?? `Type ${t}`;
}

export function setField(bak: Bak, slot: number, key: string, value: number): void {
  assertEditable(bak);
  assertSlot(bak, slot);
  const def = FIELD_BY_KEY.get(key);
  if (!def) throw new Error(`Unknown field "${key}"`);
  if (!def.writable) throw new Error(`Field "${key}" is read-only (confidence: ${def.confidence})`);
  const type = batteryType(bak, slot);
  if (!appliesTo(def, type, bak.charger)) throw new Error(`Field "${key}" is not a setting of ${type} memories`);
  const own = fieldFor(def, type, bak.charger);
  if (own.unmapped) throw new Error(`Field "${key}": where ${type} memories keep it is not known yet`);
  const problem = valueProblem(own, value);
  if (problem) throw new Error(`Field "${key}": ${problem}`);
  const at = recordOffset(slot) + own.offset;
  let raw = Math.round(value / def.scale);
  if (def.bit !== undefined) raw = value ? bak.bytes[at]! | (1 << def.bit) : bak.bytes[at]! & ~(1 << def.bit);
  writeRaw(bak.bytes, at, def.kind, raw);
}

// Lithium types count cells alike, so a count carries over between them. The others count differently.
const LITHIUM: readonly string[] = ['LiPo', 'LiIo', 'LiFe', 'LiHV', 'LTO'];

/** Why the battery type of this memory cannot be changed, or null if it can. */
export function retypeProblem(bak: Bak, slot: number): string | null {
  const types: readonly string[] = bak.charger.retype ?? [];
  if (!types.length) return `Changing the battery type is not supported for ${bak.charger.name} files`;
  if ((bak.bytes[recordOffset(slot)]! | (bak.bytes[recordOffset(slot) + 1]! << 8)) !== USER_MARKER) return 'Built-in memories keep their battery type';
  const type = batteryType(bak, slot);
  return types.includes(type) ? null : `${type} memories cannot be changed to another type yet`;
}

/**
 * Changes a memory to another battery type. Settings both types have are kept, and the voltages become the new
 * type's defaults from the manual. A cell count carries over between lithium types and is otherwise set to Auto.
 *
 * `file` is the backup as opened (by default, `bak` as it is now). Voltages, and settings the new type does not
 * have, return to what it holds, so that no edit made under another type stays behind unseen. Changing back
 * to the type the file has also brings back its voltages, cell count and cycle mode.
 */
export function changeType(bak: Bak, slot: number, type: BatteryType, file: Bak = parseBak(bak.bytes, bak.charger)): void {
  assertEditable(bak);
  assertSlot(bak, slot);
  const problem = retypeProblem(bak, slot);
  if (problem) throw new Error(problem);
  if (!bak.charger.retype!.includes(type)) throw new Error(`A memory cannot be changed to ${type}`);
  const from = batteryType(bak, slot);
  if (type === from) return;
  const at = recordOffset(slot);
  const back = (offset: number, length: number) => bak.bytes.set(file.bytes.subarray(at + offset, at + offset + length), at + offset);
  const size = (def: FieldDef) => (def.kind === 'u32' ? 4 : def.kind === 'u16' ? 2 : 1);
  const toFile = batteryType(file, slot) === type;

  bak.bytes[at + BATTERY_TYPE_OFFSET] = bak.charger.types.indexOf(type);
  for (const def of FIELDS) {
    if (def.offsets) {
      for (const offset of Object.values(def.offsets)) back(offset, size(def));
    } else if (!appliesTo(def, type, bak.charger)) {
      if (def.bit === undefined) back(def.offset, size(def));
      else {
        const mask = 1 << def.bit;
        bak.bytes[at + def.offset] = (bak.bytes[at + def.offset]! & ~mask) | (file.bytes[at + def.offset]! & mask);
      }
    }
  }
  const cells = FIELD_BY_KEY.get('cells')!;
  const cycle = FIELD_BY_KEY.get('cycle_mode')!;
  if (toFile) {
    back(cells.offset, 1);
    back(cycle.offset, 1);
    return;
  }
  for (const def of FIELDS) {
    if (!def.voltage || !appliesTo(def, type, bak.charger)) continue;
    setField(bak, slot, def.key, VOLTAGES[def.voltage][type]!.def);
  }
  if (appliesTo(cells, type, bak.charger) && !(LITHIUM.includes(from) && LITHIUM.includes(type))) bak.bytes[at + cells.offset] = 0;
  if (appliesTo(cycle, type, bak.charger) && getField(bak, slot, cycle) > fieldFor(cycle, type, bak.charger).max) bak.bytes[at + cycle.offset] = 0;
}

/** Changes one charger-wide setting. Only chargers whose profile lists it have it. */
export function setSystem(bak: Bak, key: string, value: number): void {
  assertEditable(bak);
  const def = bak.charger.system?.find((d) => d.key === key);
  if (!def) throw new Error(`Unknown setting "${key}" for ${bak.charger.name}`);
  if (!def.writable) throw new Error(`Setting "${key}" is read-only`);
  const problem = systemProblem(def, value);
  if (problem) throw new Error(`Setting "${key}": ${problem}`);
  const raw = Math.round(value / def.scale);
  for (let i = 0; i < systemSize(def); i++) bak.bytes[def.offset + i] = (raw / 256 ** i) & 0xff;
}

/** What the charger's list shows: the field's own value, or EXTRA_CHOICE while the merged on/off field is on. */
export function getChoice(bak: Bak, slot: number, def: FieldDef): number {
  const extra = def.extraChoice;
  return extra && getField(bak, slot, FIELD_BY_KEY.get(extra.key)!) === 1 ? EXTRA_CHOICE : getField(bak, slot, def);
}

export function setChoice(bak: Bak, slot: number, def: FieldDef, value: number): void {
  const extra = def.extraChoice;
  if (extra) setField(bak, slot, extra.key, value === EXTRA_CHOICE ? 1 : 0);
  setField(bak, slot, def.key, extra && value === EXTRA_CHOICE ? extra.store : value);
}

export function formatChoice(bak: Bak, slot: number, def: FieldDef): string {
  const value = getChoice(bak, slot, def);
  return value === EXTRA_CHOICE && def.extraChoice ? def.extraChoice.label : formatValue(fieldFor(def, batteryType(bak, slot), bak.charger), value);
}

/** A damaged order table is shown as it is, but never rewritten. */
function assertOrder(bak: Bak): void {
  if (bak.order.length !== bak.recordCount || !validOrder(bak.order)) {
    throw new Error('The order table is damaged, so memories cannot be moved or added');
  }
}

/** Moves the memory in physical `slot` to display position `pos` (0 = first). Only the order table changes. */
export function moveInOrder(bak: Bak, slot: number, pos: number): void {
  assertEditable(bak);
  assertOrder(bak);
  assertSlot(bak, slot);
  if (!Number.isInteger(pos) || pos < 0 || pos >= bak.recordCount) {
    throw new Error(`Position ${pos} out of range (0..${bak.recordCount - 1})`);
  }
  const order = bak.order.filter((s) => s !== slot);
  order.splice(pos, 0, slot);
  bak.order = order;
  for (let i = 0; i < order.length; i++) bak.bytes[ORDER_OFFSET + 2 + i] = order[i]!;
}

/**
 * Adds a user memory as a copy of the one in `source`, the way the charger does it: the record goes in the first free
 * slot, the count goes up, it is listed right after its source and its run counter starts at 0. Slots in `avoid`
 * are not taken. Returns the new slot.
 */
export function addMemory(bak: Bak, source: number, name: string, avoid: readonly number[] = []): number {
  assertEditable(bak);
  assertOrder(bak);
  assertSlot(bak, source);
  let slot = 0;
  while (hasMemory(bak, slot) || avoid.includes(slot)) slot++;
  if (slot >= MAX_MEMORIES) throw new Error(`The charger holds at most ${MAX_MEMORIES} memories`);
  const to = recordOffset(slot);
  const record = bak.bytes.slice(recordOffset(source), recordOffset(source) + RECORD_SIZE);
  record[0] = USER_MARKER & 0xff;
  record[1] = USER_MARKER >> 8;
  record.fill(0, NAME_OFFSET, NAME_END);
  const counter = FIELD_BY_KEY.get('run_counter')!.offset;
  record.fill(0, counter, counter + 2);
  const draft: Bak = { ...bak, bytes: Uint8Array.from(bak.bytes), order: [...bak.order, slot], recordCount: bak.recordCount + 1 };
  draft.bytes.set(record, to);
  setName(draft, slot, name); // throws before anything in `bak` changes
  insertMemory(bak, slot, draft.bytes.subarray(to, to + RECORD_SIZE), bak.order.indexOf(source) + 1);
  return slot;
}

function setOrder(bak: Bak, order: number[]): void {
  bak.order = order;
  bak.recordCount = order.length;
  bak.bytes[ORDER_OFFSET] = order.length;
  order.forEach((s, i) => { bak.bytes[ORDER_OFFSET + 2 + i] = s; });
}

/** Puts a record in a free slot and lists it at display position `pos`. */
export function insertMemory(bak: Bak, slot: number, record: Uint8Array, pos: number): void {
  assertEditable(bak);
  assertOrder(bak);
  if (hasMemory(bak, slot) || slot >= MAX_MEMORIES || bak.recordCount >= MAX_MEMORIES) throw new Error(`Slot ${slot} is not free`);
  bak.bytes.set(record, recordOffset(slot));
  setOrder(bak, [...bak.order.slice(0, pos), slot, ...bak.order.slice(pos)]);
}

/**
 * Takes a user memory off the list the way a DX8 does: the entries after it move up, the freed entry becomes 0xFF, and
 * every other memory keeps its slot. The record itself stays, as it does on the charger.
 */
export function deleteMemory(bak: Bak, slot: number): void {
  assertEditable(bak);
  assertSlot(bak, slot);
  assertOrder(bak);
  if (isBuiltIn(bak, slot)) throw new Error('Built-in memories cannot be deleted');
  setOrder(bak, bak.order.filter((s) => s !== slot));
  bak.bytes[ORDER_OFFSET + 2 + bak.recordCount] = 0xff;
}

/**
 * Takes back a memory added with addMemory. Memories added after it move to the slot of the one before, so that no gap
 * is left; the result says where each went. Freed bytes return to what `original` holds.
 */
export function removeAddedMemory(bak: Bak, original: Bak, slot: number): Map<number, number> {
  assertSlot(bak, slot);
  if (hasMemory(original, slot)) throw new Error('Only a memory added since the file was opened can be removed');
  const later = bak.order.filter((s) => s > slot && !hasMemory(original, s)).sort((a, b) => a - b);
  const moved = new Map<number, number>();
  let free = slot;
  for (const s of later) {
    bak.bytes.copyWithin(recordOffset(free), recordOffset(s), recordOffset(s + 1));
    moved.set(s, free);
    free = s;
  }
  bak.bytes.set(original.bytes.subarray(recordOffset(free), recordOffset(free + 1)), recordOffset(free));
  const last = bak.recordCount - 1;
  setOrder(bak, bak.order.filter((s) => s !== slot).map((s) => moved.get(s) ?? s));
  bak.bytes[ORDER_OFFSET + 2 + last] = original.bytes[ORDER_OFFSET + 2 + last]!;
  return moved;
}

export interface ByteDiff { offset: number; a: number; b: number }

export function diffBytes(a: Uint8Array, b: Uint8Array): ByteDiff[] {
  const out: ByteDiff[] = [];
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] ?? -1;
    const y = b[i] ?? -1;
    if (x !== y) out.push({ offset: i, a: x, b: y });
  }
  return out;
}

/** Human-readable location of an absolute offset, using the field table where it matches. */
export function describeOffset(offset: number, listed: number | readonly number[] = MAX_MEMORIES, charger?: Charger): string {
  if (offset < 0x50) return 'header (0x00-0x4F)';
  if (offset < 0x200) return 'header padding';
  if (offset < 0x2b4) {
    const s = charger?.system?.find((d) => offset >= d.offset && offset < d.offset + systemSize(d));
    return `global settings block: ${s?.key ?? 'UNMAPPED'} (+0x${(offset - 0x200).toString(16)})`;
  }
  if (offset >= ORDER_OFFSET && offset < ORDER_OFFSET + 2 + MAX_MEMORIES) {
    const i = offset - ORDER_OFFSET;
    return i === 0 ? 'order table: record count' : i === 1 ? 'order table: pad' : `order table entry ${i - 2}`;
  }
  if (offset >= RECORDS_OFFSET && offset < RECORDS_OFFSET + MAX_MEMORIES * RECORD_SIZE) {
    const slot = Math.floor((offset - RECORDS_OFFSET) / RECORD_SIZE);
    const rel = (offset - RECORDS_OFFSET) % RECORD_SIZE;
    const tag = (typeof listed === 'number' ? slot < listed : listed.includes(slot)) ? '' : ' (not in the list)';
    if (rel < 2) return `record ${slot}${tag}: marker`;
    if (rel < NAME_END) return `record ${slot}${tag}: name area (+0x${rel.toString(16)})`;
    const f = FIELDS.filter((d) => Object.values(d.offsets ?? { LiPo: d.offset }).some((o) => rel >= o && rel < o + (d.kind === 'u32' ? 4 : d.kind === 'u16' ? 2 : 1)));
    return `record ${slot}${tag}: ${f.map((d) => d.key).join('/') || 'UNMAPPED'} (+0x${rel.toString(16)})`;
  }
  return 'unused/erased area';
}
