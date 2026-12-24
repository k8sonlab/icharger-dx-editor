import { cautions, unexpectedChanges, listChanges } from '../src/core/review.ts';
import { applyJson, exportJson } from '../src/core/json.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { diffBytes, getField, getName, getDisplayName, listRecords, parseBak, setField, setName, addMemory, moveInOrder, recordOffset, serialNumber } from '../src/core/bak.ts';
import { FIELD_BY_KEY } from '../src/core/fields.ts';
import { applyCsv, exportCsv, parseCsv } from '../src/core/csv.ts';
import { syntheticBak } from './helpers.ts';

const same = (a: Uint8Array, b: Uint8Array) => assert.equal(diffBytes(a, b).length, 0);

test('parses synthetic file', () => {
  const bak = parseBak(syntheticBak());
  assert.equal(bak.recordCount, 3);
  assert.deepEqual(bak.order, [1, 0, 2]);
  const recs = listRecords(bak);
  assert.equal(recs[0]!.name, 'LiPo');
  assert.equal(recs[1]!.name, 'LiPo_test'); // display guess
  assert.equal(recs[1]!.nameGuessed, true);
  assert.equal(getName(bak, 1), 'iPo_test'); // stored form
  assert.equal(recs[0]!.nameGuessed, false);
  assert.equal(recs[1]!.builtIn, false);
  assert.equal(recs[0]!.builtIn, true);
  assert.equal(getField(bak, 2, FIELD_BY_KEY.get('battery_type')!), 2);
  assert.equal(getField(bak, 0, FIELD_BY_KEY.get('charge_current_A')!), 8.9);
  assert.equal(getField(bak, 0, FIELD_BY_KEY.get('charge_max_capacity_pct')!), 120);
  assert.equal(getField(bak, 0, FIELD_BY_KEY.get('charge_cut_temp_C')!), 45);
});

test('csv round trip without edits is byte-identical', () => {
  const orig = syntheticBak();
  const bak = parseBak(orig);
  const changes = applyCsv(bak, exportCsv(parseBak(orig)));
  assert.equal(changes.length, 0);
  same(bak.bytes, orig);
});

test('editing one field changes only its bytes', () => {
  const orig = syntheticBak();
  const bak = parseBak(orig);
  setField(bak, 1, 'capacity_mAh', 1200);
  const d = diffBytes(orig, bak.bytes);
  assert.equal(d.length, 2); // 5600 -> 1200 flips both bytes
  assert.ok(d.every((x) => x.offset >= 0x1300 + 0x28 && x.offset < 0x1300 + 0x2a));
});

test('multi-byte fields are little-endian and do not disturb neighbours', () => {
  const bak = parseBak(syntheticBak());
  setField(bak, 0, 'run_counter', 300);
  assert.equal(bak.bytes[0x1200 + 0x3b], 0x2c); // 300 = 0x012C
  assert.equal(bak.bytes[0x1200 + 0x3c], 0x01);
  assert.equal(bak.bytes[0x1200 + 0x3e], 3); // cells untouched
  assert.throws(() => setField(bak, 0, 'run_counter', 1000), /outside allowed range/);
  setField(bak, 0, 'capacity_mAh', 999900); // needs 4 bytes
  assert.equal(getField(bak, 0, FIELD_BY_KEY.get('capacity_mAh')!), 999900);
  assert.equal(bak.bytes[0x1200 + 0x2a], 0x0f); // 999900 = 0x000F4240
});

test('range checks and read-only fields are enforced', () => {
  const bak = parseBak(syntheticBak());
  assert.throws(() => setField(bak, 0, 'charge_current_A', 50), /outside allowed range/);
  assert.throws(() => setField(bak, 0, 'full_charge_mV', 9000), /outside allowed range/);
  assert.throws(() => setField(bak, 0, 'charge_end_pct', 60), /outside allowed range/);
  setField(bak, 0, 'discharge_end_pct', 30);
  assert.equal(bak.bytes[0x1200 + 0x68], 30); // 30 % saved 1E at +0x68
  assert.throws(() => setField(bak, 0, 'discharge_end_pct', 101), /outside allowed range/);
  setField(bak, 0, 'keep_charging_flag', 1);
  assert.equal(bak.bytes[0x1200 + 0x4f], 1);
  assert.throws(() => setField(bak, 5, 'capacity_mAh', 1), /out of range/);
  assert.throws(() => setField(bak, 0, 'nope', 1), /Unknown field/);
});

test('verified settings from the 3S / 8S / options diffs', () => {
  const bak = parseBak(syntheticBak());
  assert.equal(getField(bak, 0, FIELD_BY_KEY.get('cells')!), 3);
  setField(bak, 0, 'cells', 8);
  assert.equal(bak.bytes[0x1200 + 0x3e], 8); // 8S saved 08 at +0x3E
  setField(bak, 0, 'cells', 0);
  assert.equal(bak.bytes[0x1200 + 0x3e], 0); // Auto
  assert.throws(() => setField(bak, 0, 'cells', 9), /outside allowed range/);

  assert.throws(() => setField(bak, 0, 'log_interval_s', 0.4), /outside allowed range/);
  setField(bak, 0, 'log_interval_s', 1.5);
  assert.equal(bak.bytes[0x1200 + 0x39], 0x0f); // 1.5 s saved 0F at +0x39
  assert.equal(getField(bak, 0, FIELD_BY_KEY.get('log_interval_s')!), 1.5);

  assert.equal(getField(bak, 0, FIELD_BY_KEY.get('balance_start_V')!), 0.2);
  setField(bak, 0, 'balance_start_V', 0.5);
  assert.equal(bak.bytes[0x1200 + 0x48], 5); // CV-0.5 V saved 05 at +0x48
  setField(bak, 0, 'balance_start_V', 1.1);
  assert.equal(bak.bytes[0x1200 + 0x48], 11); // Always saved 0B
  assert.throws(() => setField(bak, 0, 'balance_start_V', 1.2), /outside allowed range/);
});

test('offsets confirmed by single-change diffs of a real DX8 backup', () => {
  const bak = parseBak(syntheticBak());
  const get = (k: string) => getField(bak, 0, FIELD_BY_KEY.get(k)!);
  assert.equal(get('charge_mode'), 1); // Normal; Slow 0, Fast 2, User 3
  setField(bak, 0, 'charge_mode', 2);
  assert.equal(bak.bytes[0x1200 + 0x47], 2); // Fast
  assert.throws(() => setField(bak, 0, 'charge_mode', 4), /outside allowed range/);
  setField(bak, 0, 'charge_safety_timer_min', 60);
  assert.equal(bak.bytes[0x1200 + 0x8d], 60);
  assert.throws(() => setField(bak, 0, 'charge_cut_temp_C', 90), /outside allowed range/);
  setField(bak, 0, 'charge_cut_temp_C', 60);
  assert.equal(bak.bytes[0x1200 + 0x91] | (bak.bytes[0x1200 + 0x92] << 8), 600);
  setField(bak, 0, 'cycle_count', 7);
  assert.equal(bak.bytes[0x1200 + 0x88], 7);
  setField(bak, 0, 'balance_charge_end_raw', 2);
  assert.equal(bak.bytes[0x1200 + 0x2d], 2); // OR
  assert.throws(() => setField(bak, 0, 'balance_charge_end_raw', 4), /outside allowed range/);
  setField(bak, 0, 'regen_voltage_limit_V', 36.5);
  assert.equal(bak.bytes[0x1200 + 0x9a] | (bak.bytes[0x1200 + 0x9b] << 8), 36500);
  assert.throws(() => setField(bak, 0, 'regen_current_limit_A', 31), /outside allowed range/);
  setField(bak, 0, 'regen_mode', 2);
  assert.equal(bak.bytes[0x1200 + 0x6a], 2);
  assert.equal(FIELD_BY_KEY.get('charge_safety_timer_min')!.offset, 0x8d);
});

test('each battery type writes its own voltage slot, within its own range', () => {
  const bak = parseBak(syntheticBak());
  setField(bak, 0, 'full_charge_mV', 4150);
  setField(bak, 2, 'full_charge_mV', 3650); // slot 2 is LiFe
  assert.equal(bak.bytes[0x1200 + 0x200 + 0x54]! | (bak.bytes[0x1200 + 0x200 + 0x55]! << 8), 3650);
  assert.equal(getField(bak, 2, FIELD_BY_KEY.get('full_charge_mV')!), 3650);
  assert.deepEqual(unexpectedChanges(parseBak(syntheticBak()), bak), []);
  assert.throws(() => setField(bak, 2, 'full_charge_mV', 4100), /outside allowed range/);
  assert.throws(() => setField(bak, 0, 'full_charge_mV', 3000), /outside allowed range/);
  bak.bytes[0x1200 + 0x200 + 0x50] ^= 1; // the LiPo slot of a LiFe memory is not its setting
  assert.deepEqual(unexpectedChanges(parseBak(syntheticBak()), bak), [0x1200 + 0x200 + 0x50]);
  assert.throws(() => setField(bak, 0, 'battery_type', 1), /read-only/);
});

test('NiZn, Pb, NiMH and NiCd keep their voltages in places of their own', () => {
  const bak = parseBak(syntheticBak());
  const at = 0x1200 + 0x200;
  const u16 = (o: number) => bak.bytes[at + o]! | (bak.bytes[at + o + 1]! << 8);
  const cases = [[7, 'full_charge_mV', 0xa1, 1870], [7, 'discharge_cutoff_mV', 0xa3, 1070], [8, 'full_charge_mV', 0x7a, 2370],
    [8, 'discharge_cutoff_mV', 0x7c, 1770], [5, 'discharge_cutoff_mV', 0x78, 7300], [6, 'discharge_cutoff_mV', 0x78, 9100]] as const;
  for (const [type, key, offset, value] of cases) {
    bak.bytes[at + 0x3d] = type;
    setField(bak, 2, key, value);
    assert.equal(u16(offset), value);
  }
  bak.bytes[at + 0x3d] = 5; // NiMH
  setField(bak, 2, 'ni_charge_mode', 1);
  setField(bak, 2, 'trickle_current_A', 0.13);
  assert.deepEqual([bak.bytes[at + 0x43], u16(0x72)], [1, 13]);
  assert.throws(() => setField(bak, 2, 'peak_sensitivity_mV', 21), /outside allowed range/);
  assert.throws(() => setField(bak, 0, 'trickle', 1), /not a setting of LiPo/);

  // An export from before these places were known holds the LiPo value there: it is not written.
  const before = Uint8Array.from(bak.bytes);
  const old = JSON.stringify({ format: 'icharger-dx-memories', formatVersion: 2, model: 'DX8', memories: [{ slot: 2, settings: { discharge_cutoff_mV: 3500 } }] });
  assert.deepEqual(applyJson(bak, old), []);
  assert.deepEqual(applyCsv(bak, 'slot,discharge_cutoff_mV,format_version\n2,3500,2\n'), []);
  assert.deepEqual(bak.bytes, before);
  assert.equal(applyCsv(bak, 'slot,discharge_cutoff_mV,format_version\n2,7500,3\n').length, 1);
});

test('a byte a type does not use is neither exported nor allowed to change', () => {
  const bak = parseBak(syntheticBak());
  const other = parseBak(syntheticBak());
  other.bytes[0x1200 + 0x6c] ^= 1; // delta V sensitivity of a NiMH memory, nothing on LiPo slot 0
  assert.deepEqual(unexpectedChanges(bak, other), [0x1200 + 0x6c]);
  assert.deepEqual(applyJson(bak, exportJson(other, { appVersion: '1' })), []);
  assert.deepEqual(applyCsv(bak, exportCsv(other)), []);
});

test('the save review says NiMH and NiCd discharge to a pack voltage', () => {
  for (const type of [5, 6]) {
    const bytes = syntheticBak();
    bytes[0x1200 + 0x200 + 0x3d] = type;
    const bak = parseBak(Uint8Array.from(bytes));
    setField(bak, 2, 'discharge_cutoff_mV', 7300);
    assert.deepEqual(listChanges(parseBak(bytes), bak).map((c) => c.label), ['Discharge: Discharge pack voltage']);
  }
});

test('a Power memory keeps its output and three switches', () => {
  const bytes = syntheticBak();
  const at = 0x1200 + 0x200;
  bytes[at + 0x3d] = 9;
  bytes[at + 0xbd] = 0;
  const bak = parseBak(Uint8Array.from(bytes));
  setField(bak, 2, 'power_voltage_mV', 36200);
  setField(bak, 2, 'power_current_A', 2.4);
  setField(bak, 2, 'power_lock', 1);
  setField(bak, 2, 'power_live_update', 1);
  assert.deepEqual([...bak.bytes.slice(at + 0xb9, at + 0xbe)], [0x68, 0x8d, 0xf0, 0, 5]);
  assert.throws(() => setField(bak, 2, 'power_current_A', 0.5), /outside allowed range/);
  assert.throws(() => setField(bak, 0, 'power_voltage_mV', 5000), /not a setting of LiPo/);
  assert.deepEqual(unexpectedChanges(parseBak(bytes), bak), []);
  assert.ok(listChanges(parseBak(bytes), bak).every((c) => c.label.startsWith('Power: ')));
});

test('a copied Power memory shows its lost first letter as P', () => {
  const bytes = syntheticBak();
  const at = 0x1200 + 0x200;
  bytes.fill(0, at + 2, at + 0x20);
  bytes.set(new TextEncoder().encode('ower_12V'), at + 3);
  const bak = parseBak(bytes);
  assert.deepEqual(getDisplayName(bak, 2), { name: 'Power_12V', guessed: true });
  // An export from before the guess holds the stored spelling: importing it unchanged writes nothing.
  assert.deepEqual(applyCsv(bak, 'slot,name,format_version\n2,ower_12V,3\n'), []);
  const old = { format: 'icharger-dx-memories', formatVersion: 3, model: 'DX8', memories: [{ slot: 2, name: 'ower_12V' }] };
  assert.deepEqual(applyJson(bak, JSON.stringify(old)), []);
  assert.deepEqual(bak.bytes, bytes);
  setName(bak, 2, 'Power_5V');
  assert.equal(bak.bytes[at + 2], 0);
});

test('old exports do not put the LiPo voltage into other battery types', () => {
  const bak = parseBak(syntheticBak());
  const before = Uint8Array.from(bak.bytes);
  const old = JSON.stringify({ format: 'icharger-dx-memories', formatVersion: 1, model: 'DX8', memories: [{ slot: 2, settings: { full_charge_mV: 3700 } }] });
  assert.deepEqual(applyJson(bak, old), []);
  assert.deepEqual(applyCsv(bak, 'slot,full_charge_mV,raw_hex\n2,3700,00\n'), []);
  assert.throws(() => applyCsv(bak, 'slot,full_charge_mV\n2,3700\n'), /format_version/); // old export without raw_hex
  assert.deepEqual(bak.bytes, before);
  assert.equal(applyCsv(bak, 'slot,full_charge_mV,format_version\n2,3700,2\n').length, 1);
  assert.match(cautions(bak, 2).join(' '), /above 3\.60 V, the normal limit for LiFe/);
});

test('renaming works like the charger', () => {
  const bak = parseBak(syntheticBak());
  // Lost first letter: the byte stays 0x00 and the other letters keep their place.
  setName(bak, 1, 'LiPo_new');
  assert.equal(bak.bytes[0x1300 + 2], 0);
  assert.equal(getName(bak, 1), 'iPo_new');
  // Any other name is stored in full from +0x02, like the charger's own "Test" memory.
  setName(bak, 1, 'Pack');
  assert.equal(bak.bytes[0x1300 + 2], 0x50);
  assert.equal(getName(bak, 1), 'Pack');
  setName(bak, 0, 'y'.repeat(29));
  assert.throws(() => setName(bak, 0, 'y'.repeat(30)), /longer/);
  assert.throws(() => setName(bak, 1, 'bad\u00e9'), /ASCII/);
  assert.throws(() => setName(bak, 1, ''), /empty/);
});

test('guessed first letter is display-only', () => {
  const orig = syntheticBak();
  const bak = parseBak(orig);
  const csv = exportCsv(bak);
  assert.match(csv, /LiPo_test/);
  assert.equal(applyCsv(bak, csv).length, 0); // untouched name is not rewritten
  same(bak.bytes, orig);
  const renamed = parseBak(orig);
  assert.equal(applyCsv(renamed, csv.replace('LiPo_test', 'LiPo_new')).length, 1);
  assert.equal(listRecords(renamed)[1]!.name, 'LiPo_new');
  assert.equal(renamed.bytes[0x1300 + 3], 0x69); // letters are not shifted
});

test('csv export writes no memory name a spreadsheet would run, and import takes the guard off', () => {
  for (const name of ['=1+1', '+1', '-10C', '@x', "'=x", 'a;=1']) {
    const bak = parseBak(syntheticBak());
    setName(bak, 0, name);
    const csv = exportCsv(bak);
    const cell = parseCsv(csv)[1]![2]!;
    assert.equal(cell, name.startsWith('a') ? name : `'${name}`);
    assert.deepEqual(applyCsv(bak, csv), []); // unedited: nothing changes
    const other = parseBak(syntheticBak());
    applyCsv(other, csv);
    assert.equal(getName(other, 0), name);
  }
});

test('csv import applies edits and rejects bad values', () => {
  const bak = parseBak(syntheticBak());
  const csv = exportCsv(bak).replaceAll('8.90', '9.50');
  const changes = applyCsv(bak, csv);
  assert.equal(changes.length, 3); // every row had 8.90
  assert.equal(getField(bak, 0, FIELD_BY_KEY.get('charge_current_A')!), 9.5);
  const bad = exportCsv(parseBak(syntheticBak())).replace('8.90', '99.00');
  assert.throws(() => applyCsv(parseBak(syntheticBak()), bad), /outside allowed range/);
});

// Runs only if you put your own backup at private/DX8_SAVE1.bak (git-ignored).
const real = new URL('../private/DX8_SAVE1.bak', import.meta.url);
test('real backup: csv round trip is byte-identical', { skip: !existsSync(real) }, () => {
  const orig = new Uint8Array(readFileSync(real));
  const bak = parseBak(orig);
  assert.equal(applyCsv(bak, exportCsv(parseBak(orig))).length, 0);
  same(bak.bytes, orig);
  assert.ok(bak.recordCount >= 1);
});

test('moveInOrder changes only the order table', async () => {
  const { moveInOrder } = await import('../src/core/bak.ts');
  const bak = parseBak(syntheticBak());
  const before = Uint8Array.from(bak.bytes);
  moveInOrder(bak, 2, 0); // order [1,0,2] -> [2,1,0]
  assert.deepEqual(bak.order, [2, 1, 0]);
  const changed = Array.from(bak.bytes, (v, i) => (v !== before[i] ? i : -1)).filter((i) => i >= 0);
  assert.ok(changed.every((i) => i >= 0xa00 && i < 0xa00 + 2 + 3));
  assert.throws(() => moveInOrder(bak, 5, 0), /out of range/);
});

test('parseFieldInput accepts names', async () => {
  const { parseFieldInput } = await import('../src/core/fields.ts');
  assert.equal(parseFieldInput(FIELD_BY_KEY.get('charge_mode')!, 'Fast'), 2);
  assert.equal(parseFieldInput(FIELD_BY_KEY.get('balance_start_V')!, 'always'), 1.1);
  assert.equal(parseFieldInput(FIELD_BY_KEY.get('cells')!, '4'), 4);
  assert.ok(Number.isNaN(parseFieldInput(FIELD_BY_KEY.get('cells')!, 'x')));
});

test('User-mode balance settings sit at +0x4B..+0x4E', () => {
  const bak = parseBak(syntheticBak());
  setField(bak, 0, 'balance_diff_mV', 3);
  setField(bak, 0, 'balance_over_charge_mV', 4);
  setField(bak, 0, 'balance_set_point_mV', 8);
  setField(bak, 0, 'balance_done_delay_min', 7);
  assert.deepEqual(Array.from(bak.bytes.subarray(0x1200 + 0x4b, 0x1200 + 0x4f)), [3, 4, 8, 7]);
  assert.throws(() => setField(bak, 0, 'balance_diff_mV', 11), /outside allowed range/);
  assert.throws(() => setField(bak, 0, 'balance_done_delay_min', 21), /outside allowed range/);
});

test('CSV from a spreadsheet: semicolons, decimal commas and a byte order mark', () => {
  const bak = parseBak(syntheticBak());
  const changes = applyCsv(bak, '\uFEFFslot;charge_current_A\n1;5,5\n');
  assert.deepEqual(changes.map((c) => c.to), ['5.50']);
  assert.throws(() => applyCsv(bak, 'slot,charge_current_A\n1,99\n'), /Row 2: .*outside allowed range/);
});

test('a damaged order table is never rewritten', () => {
  const bytes = syntheticBak();
  bytes[0x0a03] = bytes[0x0a02]!; // the same memory listed twice
  const bak = parseBak(bytes);
  assert.throws(() => moveInOrder(bak, 2, 0), /order table is damaged/);
  assert.throws(() => addMemory(bak, 0, 'Copy'), /order table is damaged/);
  assert.deepEqual(bak.bytes, bytes);
});

test('JSON export carries versions and imports back without changing a byte', () => {
  const bak = parseBak(syntheticBak());
  const plain = JSON.parse(exportJson(bak, { appVersion: '9.9.9' }));
  assert.deepEqual([plain.format, plain.formatVersion, plain.model, plain.appVersion], ['icharger-dx-memories', 3, 'DX8', '9.9.9']);
  assert.equal(plain.memories[0].raw, undefined);
  const text = exportJson(bak, { appVersion: '9.9.9', raw: true });
  assert.equal(JSON.parse(text).memories[0].raw.length, 512);
  assert.deepEqual(applyJson(bak, text), []);
  assert.deepEqual(bak.bytes, syntheticBak());
  const edit = (change: object) => JSON.stringify({ ...plain, ...change });
  assert.throws(() => applyJson(bak, edit({ formatVersion: 4 })), /newer editor/);
  assert.throws(() => applyJson(bak, edit({ model: 'DX12' })), /does not match/);
  assert.throws(() => applyJson(bak, edit({ memories: [{ slot: 1, settings: { charge_current_A: 99 } }] })), /outside allowed range/);
  assert.throws(() => applyJson(bak, edit({ memories: [{ slot: 1, settings: { nope: 1 } }] })), /unknown setting/);
  assert.deepEqual(applyJson(bak, edit({ memories: [{ slot: 1, settings: { charge_current_A: 5.5 } }] })).map((c) => c.to), ['5.50']);
});

test('every mapped voltage writes only its own two bytes, within its own range', () => {
  // Battery type byte, then the record offsets of charge, storage and discharge voltage with their limits in mV.
  const table = [
    ['LiPo', 0, [[0x50, 3850, 4350], [0x56, 3700, 3900], [0x5c, 3000, 4100]]],
    ['LiIo', 1, [[0x52, 3750, 4350], [0x58, 3600, 3800], [0x5e, 2500, 4000]]],
    ['LiFe', 2, [[0x54, 3300, 3800], [0x5a, 3100, 3400], [0x60, 2000, 3500]]],
    ['LiHV', 3, [[0xa6, 3900, 4400], [0xa8, 3750, 4100], [0xaa, 3000, 4250]]],
    ['LTO', 4, [[0xac, 2500, 3100], [0xae, 2400, 2600], [0xb0, 1500, 2900]]],
  ] as const;
  const keys = ['full_charge_mV', 'storage_mV', 'discharge_cutoff_mV'];
  const record = 0x1200 + 0x200; // slot 2
  for (const [type, code, slots] of table) {
    const input = syntheticBak();
    input[record + 0x3d] = code;
    for (const [i, [offset, min, max]] of slots.entries()) {
      for (const value of [min, max]) {
        const bak = parseBak(Uint8Array.from(input));
        setField(bak, 2, keys[i]!, value);
        const expected = Uint8Array.from(input);
        expected.set([value & 0xff, value >> 8], record + offset);
        assert.deepEqual(bak.bytes, expected, `${type} ${keys[i]} ${value}`);
        assert.deepEqual(unexpectedChanges(parseBak(Uint8Array.from(input)), bak), [], `${type} ${keys[i]}`);
      }
      const bak = parseBak(Uint8Array.from(input));
      for (const value of [min - 1, max + 1]) assert.throws(() => setField(bak, 2, keys[i]!, value), /outside allowed range/, `${type} ${keys[i]} ${value}`);
    }
  }
});

test('a CSV row with a blank or unknown format_version is refused', () => {
  const bak = parseBak(syntheticBak());
  for (const version of ['', '1', '4']) {
    assert.throws(() => applyCsv(bak, `slot,full_charge_mV,format_version\n2,3700,${version}\n`), /format_version/);
  }
  assert.deepEqual(bak.bytes, syntheticBak());
});

test('each Show switch changes only its own bit', () => {
  const bak = parseBak(syntheticBak());
  const at = recordOffset(1) + 0x35;
  assert.equal(getField(bak, 1, FIELD_BY_KEY.get('show_cycle')!), 1); // erased byte: everything shown
  setField(bak, 1, 'show_cycle', 0);
  assert.equal(bak.bytes[at], 0xf7);
  setField(bak, 1, 'show_charge', 0);
  assert.equal(bak.bytes[at], 0xf6);
  setField(bak, 1, 'show_cycle', 1);
  assert.equal(bak.bytes[at], 0xfe);
  assert.deepEqual(unexpectedChanges(parseBak(syntheticBak()), bak), []);
});

test('the serial number is 10 digits in the header, or nothing', () => {
  const bytes = new Uint8Array(0x40);
  assert.equal(serialNumber(bytes), null);
  bytes.set(new TextEncoder().encode('1234567890'), 0x10);
  assert.equal(serialNumber(bytes), '1234567890');
  bytes[0x1a] = 0x31; // a longer string is something else
  assert.equal(serialNumber(bytes), null);
  bytes.fill(0xff);
  assert.equal(serialNumber(bytes), null);
});
