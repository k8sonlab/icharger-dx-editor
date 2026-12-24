#!/usr/bin/env node
// CLI wrapper. All file access lives here; src/core stays browser-safe.
//
//   node src/cli.ts show   <in.bak>
//   node src/cli.ts export <in.bak> <out.json|out.csv> [--raw]
//   node src/cli.ts import <in.bak> <edits.json|edits.csv> <out.bak> [--force]
//   node src/cli.ts set    <in.bak> <out.bak> <slot> key=value [key=value ...] [--force]
//   node src/cli.ts move   <in.bak> <out.bak> <slot> <position> [--force]
//   node src/cli.ts copy   <in.bak> <out.bak> <slot> <name> [--force]
//   node src/cli.ts convert <from.bak> <into.bak> <out.bak> [slot...] [--force]
//   node src/cli.ts diff   <a.bak> <b.bak>
//
// Safety: never writes over the input file; refuses to overwrite any existing output
// unless --force is given.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { convert, planConversion } from './core/convert.ts';
import { addMemory, changeType, describeOffset, diffBytes, batteryType, getDisplayName, listRecords, moveInOrder, parseBak, getField, setField, setName } from './core/bak.ts';
import { BATTERY_TYPES, FIELDS, FIELD_BY_KEY, fieldFor, parseFieldInput } from './core/fields.ts';
import { applyCsv, exportCsv } from './core/csv.ts';
import { applyJson, exportJson } from './core/json.ts';
import { isKnownCharger } from './core/review.ts';

/** Text from a file can hold bytes that a terminal obeys, such as one that clears the screen. */
const printable = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, '?');

function load(path: string) {
  const bak = parseBak(new Uint8Array(readFileSync(path)));
  for (const w of bak.warnings) console.warn(`warning: ${printable(w)}`);
  if (bak.charger.untried && !bak.charger.viewOnly) console.warn(`warning: no edited ${bak.charger.name} file has been restored on a charger yet`);
  return bak;
}

/** A file to be changed. The editor opens an unknown header or firmware view only; the CLI does not write it at all. */
function loadToEdit(path: string) {
  const bak = load(path);
  if (!isKnownCharger(bak)) throw new Error('This file is from a charger or firmware this tool does not know, so it can be read but not changed');
  return bak;
}

const isJson = (path: string) => /\.json$/i.test(path);

function safeWrite(path: string, data: string | Uint8Array, inputs: string[], force: boolean): void {
  const abs = resolve(path);
  if (inputs.some((i) => resolve(i) === abs)) throw new Error('Refusing to overwrite an input file');
  if (existsSync(abs) && !force) throw new Error(`${path} exists; use --force to overwrite`);
  writeFileSync(abs, data);
}

function main(argv: string[]): void {
  const force = argv.includes('--force');
  const raw = argv.includes('--raw');
  const args = argv.filter((a) => a !== '--force' && a !== '--raw');
  const [cmd, ...rest] = args;

  switch (cmd) {
    case 'show': {
      const bak = load(rest[0] ?? usage());
      if (bak.charger.viewOnly || bak.charger.untried) console.log(`charger: ${bak.charger.name} (${bak.charger.viewOnly ? 'view only' : 'editing not tried on a charger yet'})`);
      console.log(`records: ${bak.recordCount}, display order: [${bak.order.join(', ')}]`);
      for (const r of listRecords(bak)) {
        const vals = FIELDS.map((f) => `${f.key}=${getField(bak, r.slot, f).toFixed(f.decimals)}`).join(' ');
        console.log(`#${r.slot} ${r.builtIn ? '[built-in]' : '[user]    '} ${printable(r.name)}${r.nameGuessed ? ' (first letter guessed)' : ''}\n    ${vals}`);
      }
      break;
    }
    case 'export': {
      const [inp, out] = rest;
      if (!inp || !out) usage();
      const bak = load(inp);
      const appVersion = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
      safeWrite(out, isJson(out) ? exportJson(bak, { appVersion, raw }) : exportCsv(bak), [inp], force);
      console.log(`wrote ${out}`);
      break;
    }
    case 'import': {
      const [inp, csv, out] = rest;
      if (!inp || !csv || !out) usage();
      const bak = loadToEdit(inp);
      const changes = (isJson(csv) ? applyJson : applyCsv)(bak, readFileSync(csv, 'utf8'));
      for (const c of changes) console.log(printable(`${c.slot === null ? 'setup' : `slot ${c.slot}`} ${c.column}: ${c.from} -> ${c.to}`));
      console.log(`${changes.length} change(s)`);
      safeWrite(out, bak.bytes, [inp, csv], force);
      console.log(`wrote ${out}. Check values on the charger before using a battery.`);
      break;
    }
    case 'set': {
      const [inp, out, slotText, ...pairs] = rest;
      if (!inp || !out || slotText === undefined || pairs.length === 0) usage();
      const slot = Number(slotText);
      const bak = loadToEdit(inp);
      const opened = parseBak(bak.bytes); // what a change of type returns to
      for (const pair of pairs) {
        const eq = pair.indexOf('=');
        if (eq < 1) throw new Error(`Expected key=value, got "${pair}"`);
        const key = pair.slice(0, eq);
        const text = pair.slice(eq + 1);
        if (key === 'name') {
          const have = getDisplayName(bak, slot).name;
          if (text === have) continue; // rewriting the name area would clear bytes after the name
          setName(bak, slot, text);
          console.log(`slot ${slot} name: ${printable(have)} -> ${text}`);
          continue;
        }
        if (key === 'battery_type') {
          const type = BATTERY_TYPES.find((t) => t.toLowerCase() === text.trim().toLowerCase());
          if (!type) throw new Error(`battery_type: "${text}" is not one of ${BATTERY_TYPES.join(', ')}`);
          const have = batteryType(bak, slot);
          changeType(bak, slot, type, opened);
          console.log(`slot ${slot} battery_type: ${have} -> ${type}`);
          continue;
        }
        const def = FIELD_BY_KEY.get(key);
        if (!def) throw new Error(`Unknown field "${key}". Fields: name, ${FIELDS.map((f) => f.key).join(', ')}`);
        const value = parseFieldInput(fieldFor(def, batteryType(bak, slot), bak.charger), text);
        if (Number.isNaN(value)) throw new Error(`${key}: "${text}" is not understood`);
        const have = getField(bak, slot, def);
        setField(bak, slot, key, value);
        console.log(`slot ${slot} ${key}: ${have.toFixed(def.decimals)} -> ${getField(bak, slot, def).toFixed(def.decimals)}`);
      }
      safeWrite(out, bak.bytes, [inp], force);
      console.log(`wrote ${out}. Check values on the charger before using a battery.`);
      break;
    }
    case 'move': {
      const [inp, out, slotText, posText] = rest;
      if (!inp || !out || slotText === undefined || posText === undefined) usage();
      const bak = loadToEdit(inp);
      const before = [...bak.order];
      moveInOrder(bak, Number(slotText), Number(posText));
      console.log(`display order: [${before.join(', ')}] -> [${bak.order.join(', ')}]`);
      safeWrite(out, bak.bytes, [inp], force);
      console.log(`wrote ${out}. Only the order table changed.`);
      break;
    }
    case 'copy': {
      const [inp, out, slotText, name] = rest;
      if (!inp || !out || slotText === undefined || name === undefined) usage();
      const bak = loadToEdit(inp);
      const slot = addMemory(bak, Number(slotText), name);
      console.log(`added memory ${slot} "${name}" as a copy of memory ${slotText}`);
      safeWrite(out, bak.bytes, [inp], force);
      console.log(`wrote ${out}. Check the memory list on the charger before using a battery.`);
      break;
    }
    case 'convert': {
      const [from, into, out, ...slotTexts] = rest;
      if (!from || !into || !out) usage();
      const source = load(from);
      const target = load(into);
      const plan = planConversion(source, target);
      // Without a list of slots: every memory the person made.
      const slots = slotTexts.length ? slotTexts.map(Number) : plan.filter((c) => !c.builtIn).map((c) => c.slot);
      for (const slot of slots) {
        const c = plan.find((x) => x.slot === slot);
        if (!c) throw new Error(`No memory in slot ${slot}`);
        console.log(printable(`slot ${slot} ${c.name} (${c.type}): ${c.problems.length ? `cannot be converted: ${c.problems.join('; ')}` : c.notes.join('; ') || 'ok'}`));
      }
      const able = plan.filter((c) => !c.problems.length && slots.includes(c.slot)).map((c) => c.slot);
      if (able.length < slots.length) throw new Error(`Nothing written. To convert the others, list their slots: ${able.join(' ')}`);
      safeWrite(out, convert(source, target, slots).bytes, [from, into], force);
      console.log(`wrote ${out}: ${into} with ${slots.length} memories added. Check each on the charger before using a battery.`);
      break;
    }
    case 'diff': {
      const [a, b] = rest;
      if (!a || !b) usage();
      const A = load(a);
      const B = load(b);
      const diffs = diffBytes(A.bytes, B.bytes);
      if (diffs.length === 0) console.log('files are identical');
      for (const d of diffs) {
        const hex = (v: number) => (v < 0 ? '--' : v.toString(16).padStart(2, '0'));
        console.log(`0x${d.offset.toString(16).padStart(4, '0')}  ${hex(d.a)} -> ${hex(d.b)}  ${describeOffset(d.offset, A.order, A.charger)}`);
      }
      if (diffs.length) console.log(`${diffs.length} byte(s) differ`);
      break;
    }
    default:
      usage();
  }
}

function usage(): never {
  console.error('usage: show <in.bak> | export <in.bak> <out.json|out.csv> [--raw] | import <in.bak> <edits.json|edits.csv> <out.bak> [--force] | set <in.bak> <out.bak> <slot> key=value... [--force] | move <in.bak> <out.bak> <slot> <position> [--force] | copy <in.bak> <out.bak> <slot> <name> [--force] | convert <from.bak> <into.bak> <out.bak> [slot...] [--force] | diff <a.bak> <b.bak>');
  process.exit(2);
}

try {
  main(process.argv.slice(2));
} catch (e) {
  console.error(`error: ${printable((e as Error).message)}`);
  process.exit(1);
}
