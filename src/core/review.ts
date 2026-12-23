// Checks around an edit: is this really a DX8 file, what changed, and is anything risky.
// Browser-safe, no Node-only APIs.

import {
  FILE_SIZE, NAME_OFFSET, NAME_END, ORDER_OFFSET, RECORDS_OFFSET, RECORD_SIZE, USER_MARKER,
  batteryType, diffBytes, formatChoice, getDisplayName, getField, hasMemory, recordOffset, retypeProblem, validOrder, type Bak,
} from './bak.ts';
import { headerMatches } from './chargers.ts';
import { formatSystem, getSystem, systemSize } from './system.ts';
import { BATTERY_TYPE_OFFSET, FIELDS, FIELD_BY_KEY, VOLTAGES, appliesTo, fieldFor, formatValue, type BatteryType, type FieldDef } from './fields.ts';

/** Structural problems. Any entry means the layout is not the one this tool understands. */
export function layoutProblems(bak: Bak): string[] {
  const out: string[] = [];
  if (bak.bytes.length !== FILE_SIZE) out.push(`The file is ${bak.bytes.length} bytes, a DX8 backup is ${FILE_SIZE}.`);
  if (bak.recordCount === 0) out.push('The file holds no memories.');
  if (!validOrder(bak.order)) return [...out, 'The list order table is damaged or has another layout.'];
  for (const s of bak.order) {
    const o = RECORDS_OFFSET + s * RECORD_SIZE;
    const marker = bak.bytes[o]! | (bak.bytes[o + 1]! << 8);
    if (marker !== 0 && marker !== USER_MARKER) { out.push(`Memory ${s} does not start with a known marker.`); break; }
    if (bak.bytes[o + BATTERY_TYPE_OFFSET]! >= bak.charger.types.length) { out.push(`Memory ${s} has an unknown battery type.`); break; }
  }
  return out;
}

/** False when this file must not be edited: another charger, or a firmware this tool has not seen. */
export function isKnownCharger(bak: Bak): boolean {
  // A charger that names itself in the file needs no header to be recognised.
  return !bak.charger.viewOnly && (bak.charger.match.model !== undefined || headerMatches(bak.charger, bak.bytes));
}

export interface ReviewChange { slot: number | null; memory: string; label: string; from: string; to: string }

/** The fewest memories that must move to turn one order into the other; the rest only shifted along. */
function movedSlots(before: number[], after: number[]): number[] {
  // Longest run of memories that kept their relative order (longest increasing subsequence).
  const from = after.map((s) => before.indexOf(s));
  const best: number[][] = [];
  from.forEach((v, i) => {
    let run: number[] = [];
    for (let j = 0; j < i; j++) if (from[j]! < v && best[j]!.length > run.length) run = best[j]!;
    best.push([...run, v]);
  });
  const kept = new Set(best.reduce((a, b) => (b.length > a.length ? b : a), []).map((i) => before[i]!));
  return after.filter((s) => !kept.has(s));
}

/** The settings to check first on a new memory. */
function summary(bak: Bak, slot: number): string {
  const type = batteryType(bak, slot);
  const parts = [type];
  const add = (key: string, text: (value: string) => string) => {
    const f = FIELD_BY_KEY.get(key)!;
    if (appliesTo(f, type, bak.charger)) parts.push(text(formatValue(fieldFor(f, type, bak.charger), getField(bak, slot, f))));
  };
  add('cells', (v) => `cells ${v}`);
  if (type === 'LiPo') add('full_charge_mV', (v) => `${v} per cell`);
  add('charge_current_A', (v) => `charge ${v}`);
  add('discharge_current_A', (v) => `discharge ${v}`);
  add('power_voltage_mV', (v) => `output ${v}`);
  add('power_current_A', (v) => `up to ${v}`);
  return parts.join(', ');
}

const MERGED = new Set(FIELDS.flatMap((f) => (f.extraChoice ? [f.extraChoice.key] : [])));

/** Every edit between two versions of the same backup, in words. */
export function listChanges(before: Bak, after: Bak, created: Bak = after): ReviewChange[] {
  const out: ReviewChange[] = [];
  const pos = (i: number) => `Position ${String(i).padStart(2, '0')}`;
  const kept = after.order.filter((s) => hasMemory(before, s)); // memories that were already there
  for (const slot of before.order) if (!hasMemory(after, slot)) out.push({ slot: null, memory: getDisplayName(before, slot).name, label: 'Deleted', from: pos(before.order.indexOf(slot)), to: 'Not there' });
  for (const d of after.charger.system ?? []) {
    const from = getSystem(before.bytes, d);
    const to = getSystem(after.bytes, d);
    if (from !== to) out.push({ slot: null, memory: 'Charger setup', label: `${d.section}: ${d.label}`, from: formatSystem(d, from), to: formatSystem(d, to) });
  }
  for (const slot of after.order) {
    if (!hasMemory(before, slot)) {
      out.push({ slot, memory: getDisplayName(after, slot).name, label: 'New memory', from: 'Not there', to: `${pos(after.order.indexOf(slot))}: ${summary(after, slot)}` });
    }
    // A new memory is compared with how it was when added (`created`), so later edits to it are listed too.
    const was = hasMemory(before, slot) ? before : created;
    const memory = getDisplayName(after, slot).name;
    const oldName = getDisplayName(was, slot).name;
    if (oldName !== memory) out.push({ slot, memory, label: 'Name', from: oldName, to: memory });
    const oldType = batteryType(was, slot);
    const type = batteryType(after, slot);
    const differs = (f: FieldDef) => getField(was, slot, f) !== getField(after, slot, f);
    for (const f of FIELDS) {
      if (MERGED.has(f.key)) continue; // listed with the field whose list it belongs to
      const merged = f.extraChoice && FIELD_BY_KEY.get(f.extraChoice.key)!;
      const retyped = oldType !== type && f.key !== 'battery_type';
      // After a change of type, compare what the two types show: each may keep a setting in a place of its own.
      if (retyped && !appliesTo(f, type, after.charger)) continue;
      const had = !retyped || appliesTo(f, oldType, after.charger);
      const stored = differs(f) || !!(merged && differs(merged));
      // A type can name the same stored value differently (0 cells), so after a change of type the names count too.
      if (had && !stored && (!retyped || formatChoice(was, slot, f) === formatChoice(after, slot, f))) continue;
      const own = fieldFor(f, type, after.charger); // some types name or place a setting their own way
      const label = own.section ? `${own.tab}, ${own.section}: ${own.label}` : `${own.tab}: ${own.label}`;
      let from = had ? formatChoice(was, slot, f) : `Not on ${oldType}`;
      let to = formatChoice(after, slot, f);
      if (from === to) { // only the value stored behind the extra choice changed, which an import can do
        from += ` (stored as ${formatValue(f, getField(was, slot, f))})`;
        to += ` (stored as ${formatValue(f, getField(after, slot, f))})`;
      }
      out.push({ slot, memory, label, from, to });
    }
  }
  // One move is one line. After several, name every memory whose position changed, so none is left out.
  const start = before.order.filter((s) => hasMemory(after, s));
  const moved = movedSlots(start, kept);
  const shown = moved.length > 1 ? kept.filter((s, i) => start[i] !== s) : moved;
  for (const slot of shown) {
    out.push({
      slot: null, memory: getDisplayName(after, slot).name, label: 'Place in list',
      from: pos(before.order.indexOf(slot)), to: pos(after.order.indexOf(slot)),
    });
  }
  return out;
}

/** Offsets that changed although no known setting lives there. Must be empty before a file is saved. */
export function unexpectedChanges(before: Bak, after: Bak): number[] {
  // Known bytes depend on the record's battery type: a LiIo memory may not change the LiPo voltage, and so on.
  // Which bits of a byte may change: a switch owns one bit, and a setting this model lacks owns none.
  const fieldBits = (r: number, type: string) => FIELDS.reduce((bits, def) => {
    if (!appliesTo(def, type, after.charger)) return bits;
    const f = fieldFor(def, type, after.charger);
    if (f.unmapped || r < f.offset || r >= f.offset + (f.kind === 'u32' ? 4 : f.kind === 'u16' ? 2 : 1)) return bits;
    return bits | (f.bit === undefined ? 0xff : 1 << f.bit);
  }, 0);
  const known = (r: number, slot: number) => (r >= NAME_OFFSET && r < NAME_END ? 0xff : fieldBits(r, batteryType(after, slot)));
  const added = after.order.filter((s) => !hasMemory(before, s));
  // A new memory may be a copy of an edited one that then changed type, so it can hold settings of another type.
  const retype: readonly string[] = after.charger.retype ?? [];
  const otherTypes = (r: number, slot: number) => (retype.includes(batteryType(after, slot)) ? retype.reduce((bits, t) => bits | fieldBits(r, t), 0) : 0);
  const system = new Set((after.charger.system ?? []).filter((d) => d.writable).flatMap((d) => Array.from({ length: systemSize(d) }, (_, i) => d.offset + i)));
  const out: number[] = [];
  // A new memory must be a user memory whose unknown bytes are those of one memory that was already there.
  for (const slot of added) {
    const at = recordOffset(slot);
    const odd = (source: number) => {
      const from = recordOffset(source);
      const bad: number[] = [];
      for (let r = NAME_OFFSET; r < RECORD_SIZE; r++) if ((after.bytes[at + r]! ^ before.bytes[from + r]!) & ~(known(r, slot) | otherTypes(r, slot))) bad.push(at + r);
      return bad;
    };
    let best = odd(before.order[0]!);
    for (const s of before.order) { if (!best.length) break; const o = odd(s); if (o.length < best.length) best = o; }
    if ((after.bytes[at]! | (after.bytes[at + 1]! << 8)) !== USER_MARKER) out.push(at);
    out.push(...best);
  }
  // Only a user memory changes type, and only between types the charger profile allows.
  for (const slot of before.order) {
    if (!hasMemory(after, slot)) { out.push(ORDER_OFFSET); continue; } // no edit takes a memory away
    const from = batteryType(before, slot);
    const to = batteryType(after, slot);
    if (from !== to && (retypeProblem(before, slot) || !retype.includes(to))) out.push(recordOffset(slot) + BATTERY_TYPE_OFFSET);
  }
  for (const { offset, a, b } of diffBytes(before.bytes, after.bytes)) {
    if (system.has(offset)) continue;
    if (offset === ORDER_OFFSET && after.bytes[offset] === after.recordCount) continue;
    if (offset >= ORDER_OFFSET + 2 && offset < ORDER_OFFSET + 2 + after.recordCount) continue;
    const rel = offset - RECORDS_OFFSET;
    const slot = Math.floor(rel / RECORD_SIZE);
    if (rel >= 0 && hasMemory(after, slot) && (!hasMemory(before, slot) || !((a ^ b) & ~known(rel % RECORD_SIZE, slot)))) continue;
    out.push(offset);
  }
  return out;
}

const WARN_ABOVE_DEFAULT: readonly BatteryType[] = ['LiPo', 'LiIo', 'LiFe', 'LiHV', 'LTO'];

/** Plain-language cautions about settings that are allowed but deserve a second look. */
export function cautions(bak: Bak, slot: number): string[] {
  const type = batteryType(bak, slot);
  // A setting the battery type does not have reads as 0, so it raises nothing.
  const v = (key: string) => (appliesTo(FIELD_BY_KEY.get(key)!, type) ? getField(bak, slot, FIELD_BY_KEY.get(key)!) : 0);
  const out: string[] = [];
  // The manual's default for each lithium type is also the value above which the charger warns.
  const normal = WARN_ABOVE_DEFAULT.includes(type as BatteryType) ? VOLTAGES.charge[type as BatteryType]!.def : undefined;
  if (normal !== undefined && v('full_charge_mV') > normal) out.push(`Charge voltage is above ${(normal / 1000).toFixed(2)} V, the normal limit for ${type}.`);
  if (v('not_balance') === 1 && v('cells') !== 1) out.push('Balancing is off. The charger will not even out the cells of a multi-cell pack.');
  if (v('not_balance') === 0 && v('charge_mode') === 3 && v('balance_over_charge_mV') > 0) out.push('Balance over charge is above 0, so cells can go past the set charge voltage.');
  const mAh = v('capacity_mAh');
  if (mAh > 0 && v('charge_current_A') * 1000 > mAh * 3) out.push(`Charge current is above 3C for a ${mAh} mAh battery.`);
  if (v('charge_cut_temp_C') > 60) out.push('Charge cut temperature is above 60 °C.');
  return out;
}
