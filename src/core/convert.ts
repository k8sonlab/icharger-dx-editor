// Copies memories from one charger's backup into another's. The result is a real backup of the target
// charger with new memories added: each starts as a copy of one of the target's own memories of the same
// battery type and takes over only the settings this tool knows, checked against the target's limits.
// Nothing else (header, global settings, unknown bytes) crosses over. Browser-safe, no Node-only APIs.

import { FIELDS, FIELD_BY_KEY, appliesTo, fieldFor, formatValue, isActive, valueProblem } from './fields.ts';
import { MAX_MEMORIES, addMemory, batteryType, getChoice, getDisplayName, getField, isBuiltIn, listRecords, moveInOrder, parseBak, setField, type Bak } from './bak.ts';
import { isKnownCharger, layoutProblems, unexpectedChanges } from './review.ts';

export interface Candidate {
  slot: number; // in the source
  name: string;
  type: string;
  builtIn: boolean;
  problems: string[]; // why it cannot be converted; empty if it can
  notes: string[]; // what does not cross over and needs a look on the charger
}

/** Settings that are not carried over: a new memory has not run yet. */
const SKIPPED = new Set(['run_counter']);

/** The target's own memory to start from: its built-in one of that type if it has it. */
function templateFor(target: Bak, type: string): number | undefined {
  const same = listRecords(target).filter((r) => batteryType(target, r.slot) === type);
  return (same.find((r) => r.builtIn) ?? same[0])?.slot;
}

function assertPair(source: Bak, target: Bak): void {
  if (source.charger.id === target.charger.id) throw new Error(`Both files are ${target.charger.name} backups`);
  // A view-only Duo still says which model it is, so it can be read. An unknown header cannot be trusted to mean DX8.
  if (!isKnownCharger(source) && !source.charger.match.model) throw new Error('The open file is from a charger this tool does not know, so it cannot be converted');
  if (!isKnownCharger(target)) throw new Error('The backup to add the memories to must be from a charger and firmware this tool can edit');
  const bad = [...layoutProblems(source), ...layoutProblems(target)];
  if (bad.length) throw new Error(bad.join(' '));
}

/** Adds one memory to `target` (mutates it) and says what went wrong or was left behind. */
function copyMemory(source: Bak, target: Bak, from: number): Candidate {
  const { name } = getDisplayName(source, from);
  const type = batteryType(source, from);
  const found: Candidate = { slot: from, name, type, builtIn: isBuiltIn(source, from), problems: [], notes: [] };
  if (!(target.charger.types as readonly string[]).includes(type)) {
    found.problems.push(`The ${target.charger.name} has no ${type} battery type`);
    return found;
  }
  const template = templateFor(target, type);
  if (template === undefined) {
    found.problems.push(`The ${target.charger.name} backup has no ${type} memory to start from`);
    return found;
  }
  let to: number;
  try { to = addMemory(target, template, name); }
  catch (e) { found.problems.push((e as Error).message); return found; }
  moveInOrder(target, to, target.recordCount - 1);
  for (const def of FIELDS) {
    if (SKIPPED.has(def.key) || !appliesTo(def, type, source.charger) || !appliesTo(def, type, target.charger)) continue;
    const own = fieldFor(def, type, target.charger);
    if (own.unmapped || fieldFor(def, type, source.charger).unmapped) {
      found.notes.push(`${own.label} is the ${target.charger.name} template's`);
      continue;
    }
    const value = getField(source, from, def);
    // A value the template already holds still has to be one the target takes. 0 (Auto, Off) may stay: the file has it.
    if (value === getField(target, to, def) && (value === 0 || !valueProblem(own, value))) continue;
    const shown = formatValue(fieldFor(def, type, source.charger), value);
    // Whether the source charger uses it at all, with the memory's other settings.
    const used = !def.activeWhen || isActive(def, getChoice(source, from, FIELD_BY_KEY.get(def.activeWhen.key)!));
    if (!def.writable) {
      if (used && def.key !== 'battery_type') found.notes.push(`${own.label} was ${shown} and is not copied`);
      continue;
    }
    if (valueProblem(own, value) && !used) found.notes.push(`${own.label} ${shown} is not in use and is not copied`);
    else if (valueProblem(own, value)) found.problems.push(`${own.tab}: ${own.label} ${shown} is outside what the ${target.charger.name} takes`);
    else setField(target, to, def.key, value);
  }
  if (['NiMH', 'NiCd', 'Pb'].includes(type)) found.notes.push(`Other ${type} settings are the ${target.charger.name} template's`);
  return found;
}

const clone = (bak: Bak) => parseBak(bak.bytes);

/** What would happen to each source memory. Changes neither file. */
export function planConversion(source: Bak, target: Bak): Candidate[] {
  assertPair(source, target);
  return source.order.map((slot) => copyMemory(source, clone(target), slot));
}

/** A copy of `target` with the chosen source memories added at the end of its list. All of them, or an error. */
export function convert(source: Bak, target: Bak, slots: readonly number[]): Bak {
  assertPair(source, target);
  if (!slots.length) throw new Error('No memories were chosen');
  if (target.recordCount + slots.length > MAX_MEMORIES) {
    throw new Error(`The charger holds at most ${MAX_MEMORIES} memories: there is room for ${MAX_MEMORIES - target.recordCount} more`);
  }
  const out = clone(target);
  for (const slot of slots) {
    const done = copyMemory(source, out, slot);
    if (done.problems.length) throw new Error(`${done.name}: ${done.problems.join('; ')}`);
  }
  if (unexpectedChanges(target, out).length) throw new Error('A safety check found a change outside the known settings');
  return out;
}
