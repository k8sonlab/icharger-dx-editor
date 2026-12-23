// JSON export / import. Pure string in, string out (no fs).
//
// As with CSV, import only applies values that DIFFER from the file, so an unedited export produces a
// byte-identical .bak. The optional `raw` record bytes are for reference and are never written back.
// Raise FORMAT_VERSION when the layout changes in a way older code would read wrongly, and keep
// reading the older versions here.

import { FIELDS, FIELD_BY_KEY, fieldFor, isExported, parseFieldInput, staleVoltage } from './fields.ts';
import { batteryType, getDisplayName, isSameName, getField, hasMemory, listRecords, setField, setName, setSystem, recordOffset, RECORD_SIZE, type Bak } from './bak.ts';
import { isKnownCharger } from './review.ts';
import { getSystem, type SystemField } from './system.ts';
import type { Change } from './csv.ts';

export const FORMAT = 'icharger-dx-memories';
export const FORMAT_VERSION = 3; // 1 and 2 held the LiPo voltage under battery types whose own place was not known

export function exportJson(bak: Bak, options: { appVersion: string; raw?: boolean }): string {
  const records = new Map(listRecords(bak).map((r) => [r.slot, r]));
  const memories = bak.order.filter((slot) => records.has(slot)).map((slot) => ({
    slot,
    builtIn: records.get(slot)!.builtIn,
    name: records.get(slot)!.name,
    settings: Object.fromEntries(FIELDS.filter((f) => isExported(f, batteryType(bak, slot), bak.charger)).map((f) => [f.key, Number(getField(bak, slot, f).toFixed(f.decimals))])),
    ...(options.raw && {
      raw: Array.from(bak.bytes.subarray(recordOffset(slot), recordOffset(slot) + RECORD_SIZE), (b) => b.toString(16).padStart(2, '0')).join(''),
    }),
  }));
  const model = isKnownCharger(bak) || bak.charger.viewOnly ? bak.charger.id : 'unknown';
  // Charger-wide settings, for chargers whose setup is known.
  const value = (d: SystemField) => Number(getSystem(bak.bytes, d).toFixed(d.decimals));
  const setup = bak.charger.system && Object.fromEntries(bak.charger.system.map((d) => [d.key, value(d)]));
  return JSON.stringify({ format: FORMAT, formatVersion: FORMAT_VERSION, model, appVersion: options.appVersion, ...(setup && { setup }), memories }, null, 2) + '\n';
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Applies an export onto `bak` (mutates it). Throws on the first problem, so apply to a copy to get all or nothing. */
export function applyJson(bak: Bak, text: string): Change[] {
  let data: unknown;
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw new Error('This is not a JSON file'); }
  if (!isObject(data) || data['format'] !== FORMAT || !Array.isArray(data['memories'])) throw new Error('This is not a memory export from this editor');
  const version = data['formatVersion'];
  if (version !== 1 && version !== 2 && version !== FORMAT_VERSION) throw new Error(`Format version ${String(data['formatVersion'])} is not supported; it may come from a newer editor`);
  if (data['model'] !== bak.charger.id || !isKnownCharger(bak)) throw new Error(`Exported for "${String(data['model'])}", which does not match the open ${bak.charger.name} backup`);
  const changes: Change[] = [];
  const setup = data['setup'] ?? {};
  if (!isObject(setup)) throw new Error('setup must be an object');
  for (const [key, want] of Object.entries(setup)) {
    const d = bak.charger.system?.find((f) => f.key === key);
    if (!d) throw new Error(`Unknown charger setting "${key}"`);
    if (typeof want !== 'number') throw new Error(`Charger setting ${key}: "${String(want)}" is not a number`);
    const have = getSystem(bak.bytes, d);
    if (Math.abs(want - have) <= 1e-9 || want === Number(have.toFixed(d.decimals))) continue;
    setSystem(bak, key, want);
    changes.push({ slot: null, column: key, from: have.toFixed(d.decimals), to: want.toFixed(d.decimals) });
  }
  const seen = new Set<number>();
  for (const m of data['memories']) {
    const slot = isObject(m) ? m['slot'] : undefined;
    if (!isObject(m) || typeof slot !== 'number' || !hasMemory(bak, slot) || seen.has(slot)) {
      throw new Error(`Invalid or repeated slot "${String(slot)}"`);
    }
    seen.add(slot);
    const name = m['name'];
    if (name !== undefined) {
      const have = getDisplayName(bak, slot).name;
      if (typeof name !== 'string') throw new Error(`Slot ${slot}: name must be text`);
      if (!isSameName(bak, slot, name)) {
        setName(bak, slot, name);
        changes.push({ slot, column: 'name', from: have, to: name });
      }
    }
    const settings = m['settings'] ?? {};
    if (!isObject(settings)) throw new Error(`Slot ${slot}: settings must be an object`);
    for (const [key, value] of Object.entries(settings)) {
      const f = FIELD_BY_KEY.get(key);
      if (!f) throw new Error(`Slot ${slot}: unknown setting "${key}"`);
      if (staleVoltage(f, batteryType(bak, slot), version)) continue; // that was the LiPo value
      const want = typeof value === 'number' ? value : typeof value === 'string' ? parseFieldInput(fieldFor(f, batteryType(bak, slot), bak.charger), value) : NaN;
      if (Number.isNaN(want)) throw new Error(`Slot ${slot}, ${key}: "${String(value)}" is not a number`);
      const have = getField(bak, slot, f);
      if (Math.abs(want - have) <= 1e-9 || want === Number(have.toFixed(f.decimals))) continue;
      try { setField(bak, slot, key, want); }
      catch (e) { throw new Error(`Slot ${slot}: ${(e as Error).message}`); }
      changes.push({ slot, column: key, from: have.toFixed(f.decimals), to: want.toFixed(f.decimals) });
    }
  }
  return changes;
}
