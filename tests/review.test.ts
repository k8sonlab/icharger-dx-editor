import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addMemory, changeType, batteryType, removeAddedMemory, getChoice, setChoice, formatChoice, EXTRA_CHOICE, listRecords, getDisplayName, getField, moveInOrder, parseBak, recordOffset, setField, setName } from '../src/core/bak.ts';
import { applyCsv, exportCsv } from '../src/core/csv.ts';
import { applyJson, exportJson } from '../src/core/json.ts';
import { FIELDS, FIELD_BY_KEY, VOLTAGES, displayNumber, formatValue, isActive, appliesTo, fieldFor, parseFieldInput } from '../src/core/fields.ts';
import { cautions, isKnownCharger, layoutProblems, listChanges, unexpectedChanges } from '../src/core/review.ts';
import { syntheticBak, syntheticDuoBak } from './helpers.ts';

const size = { u8: 1, u16: 2, u32: 4 };

test('field table: unique keys, no overlapping bytes, consistent choices', () => {
  assert.equal(FIELD_BY_KEY.size, FIELDS.length);
  const owner = new Map<string, string>(); // per bit: switches may share a byte, never a bit
  for (const f of FIELDS) {
    for (let i = f.offset; i < f.offset + size[f.kind]; i++) {
      for (const bit of f.bit === undefined ? [0, 1, 2, 3, 4, 5, 6, 7] : [f.bit]) {
        assert.equal(owner.get(`${i}.${bit}`), undefined, `${f.key} overlaps ${owner.get(`${i}.${bit}`)}`);
        owner.set(`${i}.${bit}`, f.key);
      }
    }
    if (f.activeWhen) assert.ok(FIELD_BY_KEY.has(f.activeWhen.key));
    for (const o of f.options ?? []) if (!o.unverified) assert.ok(o.value >= f.min && o.value <= f.max, `${f.key} ${o.label}`);
  }
});

test('accepts the known layout and rejects others', () => {
  const good = parseBak(syntheticBak());
  assert.deepEqual(layoutProblems(good), []);
  assert.equal(isKnownCharger(good), true);
  const longer = new Uint8Array(0x6000).fill(0xff);
  longer.set(syntheticBak());
  assert.match(layoutProblems(parseBak(longer))[0]!, /bytes/);
  const marker = syntheticBak();
  marker[0x1200] = 0x77;
  assert.match(layoutProblems(parseBak(marker))[0]!, /marker/);
  const type = syntheticBak();
  type[recordOffset(0) + FIELD_BY_KEY.get('battery_type')!.offset] = 10; // one past the last known type
  assert.match(layoutProblems(parseBak(type))[0]!, /unknown battery type/);
  const header = syntheticBak();
  header[0] = 1;
  assert.equal(isKnownCharger(parseBak(header)), false);
});

test('lists every edit in words and finds no stray bytes', () => {
  const before = parseBak(syntheticBak());
  const after = parseBak(syntheticBak());
  assert.deepEqual(listChanges(before, after), []);
  setField(after, 1, 'charge_mode', 2);
  setField(after, 1, 'full_charge_mV', 4150);
  setField(after, 1, 'charge_safety_timer_min', 60);
  setName(after, 1, 'Pack');
  moveInOrder(after, 2, 0);
  const text = listChanges(before, after).map((c) => `${c.label}|${c.from}|${c.to}`);
  assert.deepEqual(text, [
    'Name|LiPo_test|Pack',
    'Charge: Charge mode|Normal Balance|Fast Balance',
    'Charge: Cell voltage|4.20 V|4.15 V',
    'Charge, Safety: Safety timer|Off|60 min',
    'Place in list|Position 02|Position 00',
  ]);
  assert.deepEqual(unexpectedChanges(before, after), []);
  after.bytes[0x210] = 1; // global settings: never touched by this tool
  assert.deepEqual(unexpectedChanges(before, after), [0x210]);
});

test('after several moves the review names every memory whose position changed', () => {
  const places = (order: number[]) => {
    const before = parseBak(syntheticBak());
    const after = parseBak(syntheticBak());
    const start = [...before.order];
    order.forEach((i, pos) => moveInOrder(after, start[i]!, pos));
    return listChanges(before, after).map((c) => `${c.from} > ${c.to}`);
  };
  assert.deepEqual(places([2, 1, 0]), ['Position 02 > Position 00', 'Position 00 > Position 02']);
  assert.deepEqual(places([1, 2, 0]), ['Position 00 > Position 02']);
});

test('cycle modes follow the manual order, without STO where there is no storage', () => {
  const bytes = syntheticBak();
  const bak = parseBak(bytes);
  const mode = FIELD_BY_KEY.get('cycle_mode')!;
  assert.equal(formatValue(mode, 4), 'CHG>DCHG STO');
  setField(bak, 0, 'cycle_mode', 5);
  assert.equal(getField(bak, 0, mode), 5);
  assert.throws(() => setField(bak, 0, 'cycle_mode', 6), /outside allowed range/);
  bak.bytes[recordOffset(0) + FIELD_BY_KEY.get('battery_type')!.offset] = 8; // Pb
  setField(bak, 0, 'cycle_mode', 3);
  assert.throws(() => setField(bak, 0, 'cycle_mode', 4), /outside allowed range/);
});

test('limits and zero words are applied on write', () => {
  const bak = parseBak(syntheticBak());
  const timer = FIELD_BY_KEY.get('charge_safety_timer_min')!;
  assert.equal(parseFieldInput(timer, 'off'), 0);
  assert.throws(() => setField(bak, 0, 'capacity_mAh', 20), /outside allowed range/);
  setField(bak, 0, 'capacity_mAh', 0);
});

test('cautions flag risky but allowed settings', () => {
  const bak = parseBak(syntheticBak());
  assert.deepEqual(cautions(bak, 0), []);
  setField(bak, 0, 'full_charge_mV', 4300);
  setField(bak, 0, 'not_balance', 1);
  assert.equal(cautions(bak, 0).length, 2);
});

test('no field loses precision in the CSV or on screen', () => {
  for (const f of FIELDS) {
    const max = Math.round(f.max / f.scale);
    for (let raw = Math.round(f.min / f.scale); raw <= max; raw += Math.max(1, Math.floor(max / 997))) {
      const value = Math.round(raw * f.scale * 1e6) / 1e6;
      assert.equal(Math.round(Number(value.toFixed(f.decimals)) / f.scale), raw, `${f.key} CSV ${raw}`);
      assert.equal(Math.round(Number(displayNumber(f, value)) / (f.display?.factor ?? 1) / f.scale), raw, `${f.key} screen ${raw}`);
    }
  }
  const bak = parseBak(syntheticBak());
  const limit = FIELD_BY_KEY.get('regen_voltage_limit_V')!;
  const at = recordOffset(0) + limit.offset;
  bak.bytes.set([12345 & 0xff, 12345 >> 8], at);
  assert.equal(applyCsv(bak, exportCsv(bak)).length, 0);
  assert.equal(getField(bak, 0, limit), 12.345);
  assert.equal(formatValue(limit, 12), '12.0 V');
});

test('a new memory is a copy listed after its source, and removing it restores the file', () => {
  const before = parseBak(syntheticBak());
  const after = parseBak(syntheticBak());
  const slot = addMemory(after, 1, 'LiPo_new'); // source has the lost first letter; the copy is written in full
  assert.equal(slot, 3);
  assert.deepEqual(after.order, [1, 3, 0, 2]);
  const again = parseBak(after.bytes);
  assert.equal(again.recordCount, 4);
  assert.deepEqual(layoutProblems(again), []);
  assert.deepEqual(getDisplayName(again, 3), { name: 'LiPo_new', guessed: false });
  assert.equal(listRecords(again)[3]!.builtIn, false);
  assert.equal(getField(again, 3, FIELD_BY_KEY.get('run_counter')!), 0);
  assert.equal(getField(again, 3, FIELD_BY_KEY.get('charge_current_A')!), 8.9);
  assert.deepEqual(unexpectedChanges(before, after), []);
  assert.deepEqual(listChanges(before, after).map((c) => c.label), ['New memory']);
  after.bytes[recordOffset(3) + 0xf0] = 1; // an unknown byte no existing memory has
  assert.deepEqual(unexpectedChanges(before, after), [recordOffset(3) + 0xf0]);
  addMemory(after, 0, 'Second');
  removeAddedMemory(after, before, 3);
  assert.equal(getDisplayName(after, 3).name, 'Second');
  removeAddedMemory(after, before, 3);
  assert.deepEqual(after.bytes, before.bytes);
  assert.deepEqual(after.order, before.order);
  assert.throws(() => removeAddedMemory(after, before, 1), /added since/);
});

test('a bad name adds nothing', () => {
  const bak = parseBak(syntheticBak());
  assert.throws(() => addMemory(bak, 0, ''), /Name/);
  assert.deepEqual(bak.bytes, syntheticBak());
  assert.equal(bak.recordCount, 3);
});

test('edits to a new memory are listed in the review', () => {
  const before = parseBak(syntheticBak());
  const created = parseBak(syntheticBak());
  addMemory(created, 0, 'Fresh');
  const after = parseBak(created.bytes);
  setField(after, 3, 'charge_safety_timer_min', 60);
  assert.deepEqual(listChanges(before, after, created).map((c) => c.label), ['New memory', 'Charge, Safety: Safety timer']);
});

test('charge mode and balancing are one list, as on the charger', () => {
  const before = parseBak(syntheticBak());
  const after = parseBak(syntheticBak());
  const mode = FIELD_BY_KEY.get('charge_mode')!;
  const flag = FIELD_BY_KEY.get('not_balance')!;
  const lines = () => listChanges(before, after).map((c) => `${c.label}|${c.from}|${c.to}`);
  setChoice(after, 0, mode, EXTRA_CHOICE);
  assert.equal(getField(after, 0, flag), 1);
  assert.equal(getField(after, 0, mode), 3);
  assert.equal(formatChoice(after, 0, mode), 'Not Balance');
  assert.deepEqual(lines(), ['Charge: Charge mode|Normal Balance|Not Balance']);
  setChoice(after, 0, mode, 2);
  assert.equal(getField(after, 0, flag), 0);
  assert.equal(getChoice(after, 0, mode), 2);
  assert.deepEqual(unexpectedChanges(before, after), []);
  assert.equal(parseFieldInput(mode, 'fast'), 2);
  assert.equal(parseFieldInput(mode, 'User Balance'), 3);
  setField(before, 0, 'not_balance', 1);
  setField(after, 0, 'not_balance', 1);
  assert.deepEqual(lines(), ['Charge: Charge mode|Not Balance (stored as Normal Balance)|Not Balance (stored as Fast Balance)']);
});

test('balance start is used by every balance mode, the other balance settings only by User', () => {
  const start = FIELD_BY_KEY.get('balance_start_V')!;
  const diff = FIELD_BY_KEY.get('balance_diff_mV')!;
  assert.equal(start.section, diff.section);
  assert.deepEqual([EXTRA_CHOICE, 0, 1, 2, 3].map((m) => isActive(start, m)), [false, true, true, true, true]);
  assert.deepEqual([EXTRA_CHOICE, 0, 1, 2, 3].map((m) => isActive(diff, m)), [false, false, false, false, true]);
});

test('each battery type has only the settings and limits of its charger menus', () => {
  const keys = (type: string) => FIELDS.filter((f) => appliesTo(f, type)).map((f) => f.key);
  for (const type of ['LiIo', 'LiFe', 'LiHV', 'LTO']) assert.deepEqual(keys(type), keys('LiPo'));
  const nickelOnly = ['ni_charge_mode', 'peak_sensitivity_mV', 'peak_delay_min', 'allow_0V', 'trickle', 'trickle_current_A', 'trickle_timeout_min'];
  assert.deepEqual(keys('LiPo'), FIELDS.map((f) => f.key).filter((k) => !nickelOnly.includes(k) && !k.startsWith('power_')));
  assert.ok(nickelOnly.every((k) => keys('NiMH').includes(k) && keys('NiCd').includes(k) && !keys('Pb').includes(k)));
  assert.ok(keys('NiZn').includes('charge_mode') && !keys('NiZn').includes('storage_mV'));
  for (const type of ['NiMH', 'NiCd']) {
    for (const k of ['cells', 'charge_mode', 'not_balance', 'charge_end_pct', 'storage_mV']) assert.ok(!keys(type).includes(k), `${type} ${k}`);
  }
  assert.ok(keys('Pb').includes('restore_time_min') && !keys('Pb').includes('keep_charging_flag'));
  assert.deepEqual(keys('Power'), ['battery_type', 'power_voltage_mV', 'power_current_A', 'power_lock', 'power_auto_start', 'power_live_update',
    'charge_cut_temp_C', 'charge_safety_timer_min', 'channel_mode', 'auto_save', 'log_to_sd', 'log_after_done', 'log_interval_s', 'run_counter']);

  const cells = FIELD_BY_KEY.get('cells')!;
  assert.equal(formatValue(fieldFor(cells, 'Pb'), 15), '30 V (15S)');
  assert.equal(formatValue(fieldFor(cells, 'Pb'), 0), '12 V (6S, default)');
  const bak = parseBak(syntheticBak());
  const type = recordOffset(0) + FIELD_BY_KEY.get('battery_type')!.offset;
  assert.throws(() => setField(bak, 0, 'cells', 12), /outside allowed range/);
  bak.bytes[type] = 8; // Pb
  setField(bak, 0, 'cells', 12);
  setField(bak, 0, 'cells', 0); // the built-in memory's default
  assert.throws(() => setField(bak, 0, 'cells', 16), /outside allowed range/);
  bak.bytes[type] = 5; // NiMH
  assert.throws(() => setField(bak, 0, 'charge_mode', 1), /not a setting of NiMH/);
});

test('the earlier Stop when names are still accepted as input', () => {
  const stop = FIELD_BY_KEY.get('balance_charge_end_raw')!;
  const old = ['Cells balanced', 'End current reached', 'Either one (OR)', 'Both (AND)'];
  assert.deepEqual(old.map((name) => parseFieldInput(stop, name)), [0, 1, 2, 3]);
});

test('CSV and JSON import accept the cell names of the memory\'s battery type', () => {
  const bytes = syntheticBak();
  bytes[recordOffset(0) + FIELD_BY_KEY.get('battery_type')!.offset] = 8; // Pb
  const cells = FIELD_BY_KEY.get('cells')!;
  const viaCsv = parseBak(bytes);
  applyCsv(viaCsv, 'slot,cells\n0,12S\n');
  assert.equal(getField(viaCsv, 0, cells), 12);
  const viaJson = parseBak(bytes);
  const data = JSON.parse(exportJson(viaJson, { appVersion: 'test' }));
  data.memories.find((m: { slot: number }) => m.slot === 0).settings.cells = '15S';
  applyJson(viaJson, JSON.stringify(data));
  assert.equal(getField(viaJson, 0, cells), 15);
});

test('every cell voltage has a range and default for each battery type that shows it', () => {
  for (const f of FIELDS.filter((x) => x.voltage)) {
    for (const type of f.types!) {
      const r = VOLTAGES[f.voltage!][type];
      assert.ok(r && r.min <= r.def && r.def <= r.max, `${f.key} ${type}`);
    }
    assert.equal(f.min, VOLTAGES[f.voltage!].LiPo!.min);
  }
});

test('only the NiMH and NiCd discharge voltages are for the whole pack', () => {
  const pack = Object.entries(VOLTAGES).flatMap(([use, byType]) => Object.entries(byType).filter(([, r]) => r.wholePack).map(([type]) => `${use} ${type}`));
  assert.deepEqual(pack, ['discharge NiMH', 'discharge NiCd']);
});

test('a change to a bit that no switch owns blocks saving', () => {
  const before = parseBak(syntheticBak());
  const after = parseBak(syntheticBak());
  const at = recordOffset(1) + 0x35;
  after.bytes[at] = after.bytes[at]! ^ 0x20;
  assert.deepEqual(unexpectedChanges(before, after), [at]);
});

test('changing the battery type keeps the other settings and takes the new type\'s default voltages', () => {
  const before = parseBak(syntheticBak());
  const bak = parseBak(syntheticBak());
  const get = (key: string) => getField(bak, 1, FIELD_BY_KEY.get(key)!);
  setField(bak, 1, 'full_charge_mV', 4250); // an edit made under the old type
  changeType(bak, 1, 'LiHV', before);
  assert.equal(batteryType(bak, 1), 'LiHV');
  assert.deepEqual(['full_charge_mV', 'storage_mV', 'discharge_cutoff_mV'].map(get), [4350, 3900, 3600]);
  assert.deepEqual(['capacity_mAh', 'charge_current_A', 'cells'].map(get), [5600, 8.9, 3]);
  assert.deepEqual(unexpectedChanges(before, bak), []);
  const listed = listChanges(before, bak).map((c) => `${c.label} ${c.from} ${c.to}`);
  assert.ok(listed.includes('Setup: Battery type LiPo LiHV') && listed.includes('Charge: Cell voltage 4.20 V 4.35 V'));
  changeType(bak, 1, 'LiPo', before);
  assert.deepEqual(bak.bytes, before.bytes);
});

test('to a type that counts cells differently the count goes to Auto, and nothing the type lacks changes', () => {
  const before = parseBak(syntheticBak());
  const bak = parseBak(syntheticBak());
  setField(bak, 1, 'cycle_mode', 4); // ends in storage, which NiMH does not have
  changeType(bak, 1, 'NiMH', before);
  assert.equal(getField(bak, 1, FIELD_BY_KEY.get('cells')!), 3); // NiMH has no cell count, so the byte is left alone
  assert.equal(getField(bak, 1, FIELD_BY_KEY.get('cycle_mode')!), 0);
  assert.equal(getField(bak, 1, FIELD_BY_KEY.get('discharge_cutoff_mV')!), 800);
  assert.deepEqual(unexpectedChanges(before, bak), []);
  assert.ok(listChanges(before, bak).every((c) => !c.label.startsWith('Storage')));
  setField(bak, 1, 'trickle', 1);
  changeType(bak, 1, 'Pb', before); // Pb has no trickle charge, so it returns to what the file holds
  assert.equal(getField(bak, 1, FIELD_BY_KEY.get('cells')!), 0);
  assert.deepEqual(unexpectedChanges(before, bak), []);
  changeType(bak, 1, 'LiPo', before);
  assert.deepEqual(bak.bytes, before.bytes);
});

test('built-in memories, Power and other chargers keep their battery type', () => {
  const bak = parseBak(syntheticBak());
  assert.throws(() => changeType(bak, 0, 'LiIo'), /Built-in/);
  assert.throws(() => changeType(bak, 1, 'Power'), /cannot be changed to Power/);
  assert.throws(() => changeType(parseBak(syntheticDuoBak()), 1, 'LiIo'), /not supported/);
  const forged = parseBak(syntheticBak());
  const at = recordOffset(0) + FIELD_BY_KEY.get('battery_type')!.offset;
  forged.bytes[at] = 1;
  assert.deepEqual(unexpectedChanges(parseBak(syntheticBak()), forged), [at]);
});

test('a copy of an edited memory can change type and still be saved', () => {
  const before = parseBak(syntheticBak());
  const bak = parseBak(syntheticBak());
  setField(bak, 1, 'full_charge_mV', 4250);
  const slot = addMemory(bak, 1, 'Copy');
  const created = parseBak(bak.bytes);
  changeType(bak, slot, 'LiIo', created);
  assert.deepEqual(unexpectedChanges(before, bak), []);
  bak.bytes[recordOffset(slot) + 0xd0] = 1; // a byte no setting owns is still refused
  assert.deepEqual(unexpectedChanges(before, bak), [recordOffset(slot) + 0xd0]);
});

test('after a change of type, a different value stored behind Not Balance is still listed', () => {
  const bytes = syntheticBak();
  bytes[recordOffset(1) + 0x41] = 1; // Not Balance, over charge mode Normal
  const before = parseBak(bytes);
  const bak = parseBak(bytes);
  changeType(bak, 1, 'LiIo', before);
  setChoice(bak, 1, FIELD_BY_KEY.get('charge_mode')!, EXTRA_CHOICE);
  assert.ok(listChanges(before, bak).some((c) => c.label === 'Charge: Charge mode' && c.from.includes('stored as')));
});
