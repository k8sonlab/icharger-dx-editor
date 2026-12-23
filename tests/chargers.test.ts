import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIELD_BY_KEY, fieldFor, formatValue } from '../src/core/fields.ts';
import { RECORDS_OFFSET, recordOffset, addMemory, batteryType, getField, moveInOrder, parseBak, setField, setName, setSystem } from '../src/core/bak.ts';
import { CHARGERS, detectCharger } from '../src/core/chargers.ts';
import { isKnownCharger, layoutProblems, unexpectedChanges } from '../src/core/review.ts';
import { applyCsv, exportCsv } from '../src/core/csv.ts';
import { applyJson, exportJson } from '../src/core/json.ts';
import { syntheticBak, syntheticDuoBak, syntheticDx12Bak, syntheticSetupBak } from './helpers.ts';

test('the charger is told apart by the name in the file', () => {
  assert.equal(detectCharger(syntheticBak()).id, 'DX8');
  assert.equal(detectCharger(syntheticDuoBak('406DUO')).id, '406DUO');
  assert.equal(detectCharger(syntheticDuoBak('4010DUO')).id, '4010DUO');
});

test('Duo battery type numbers are read in the Duo order', () => {
  const bytes = syntheticDuoBak();
  const type = FIELD_BY_KEY.get('battery_type')!;
  for (const [byte, name] of ['LiPo', 'LiIo', 'LiFe', 'NiMH', 'NiCd', 'Pb', 'NiZn', 'LiHV'].entries()) {
    bytes[RECORDS_OFFSET + 0x3d] = byte;
    const bak = parseBak(bytes);
    assert.equal(batteryType(bak, 0), name);
    assert.equal(formatValue(type, getField(bak, 0, type)), name);
  }
  bytes[RECORDS_OFFSET + 0x3d] = 8;
  assert.match(layoutProblems(parseBak(bytes)).join(' '), /unknown battery type/);
  assert.match(formatValue(type, getField(parseBak(bytes), 0, type)), /^Unknown/);
});

test('a Duo backup can be edited, and only its own export goes back in', () => {
  const bak = parseBak(syntheticDuoBak());
  assert.equal(isKnownCharger(bak), true);
  const json = exportJson(bak, { appVersion: 't' });
  assert.equal(JSON.parse(json).model, '4010DUO');
  setField(bak, 0, 'charge_current_A', 40);
  assert.equal(getField(bak, 0, FIELD_BY_KEY.get('charge_current_A')!), 40);
  assert.deepEqual(unexpectedChanges(parseBak(syntheticDuoBak()), bak), []);
  assert.throws(() => applyJson(parseBak(syntheticDuoBak('406DUO')), json), /does not match/);
  // Back into the same model: nothing changes, and an edited value arrives.
  const same = parseBak(syntheticDuoBak());
  assert.deepEqual(applyJson(same, exportJson(same, { appVersion: 't' })), []);
  assert.deepEqual(same.bytes, syntheticDuoBak());
  applyJson(same, exportJson(bak, { appVersion: 't' }));
  assert.equal(getField(same, 0, FIELD_BY_KEY.get('charge_current_A')!), 40);
  assert.deepEqual(same.bytes, bak.bytes);
});

test('both 406 Duo firmware builds can be edited', () => {
  for (const build of ['Dec 12 2016 11:51:14', 'Jul  9 2020 16:43:26']) assert.equal(isKnownCharger(parseBak(syntheticDuoBak('406DUO', build))), true);
});

test('a Duo with another firmware is never changed', () => {
  const bytes = syntheticDuoBak('406DUO', 'Jan  1 2030 00:00:00');
  const bak = parseBak(bytes);
  assert.equal(isKnownCharger(bak), false);
  assert.deepEqual(applyCsv(bak, exportCsv(bak)), []);
  for (const write of [
    () => setField(bak, 0, 'charge_current_A', 1),
    () => setName(bak, 1, 'x'),
    () => moveInOrder(bak, 0, 0),
    () => addMemory(bak, 0, 'x'),
  ]) assert.throws(write, /viewed but not changed/);
  assert.deepEqual(bak.bytes, bytes);
});

test('a charger profile changes limits, also for one battery type only', () => {
  const current = FIELD_BY_KEY.get('charge_current_A')!;
  const model = { fields: { charge_current_A: { max: 40, types: { NiMH: { max: 10 } } } } };
  assert.equal(fieldFor(current, 'LiPo', model).max, 40);
  assert.equal(fieldFor(current, 'NiMH', model).max, 10);
  assert.equal(fieldFor(current, 'LiPo').max, 30);
});

test('each Duo has its own limits', () => {
  const [small, big] = ['406DUO', '4010DUO'].map((id) => CHARGERS.find((c) => c.id === id)!);
  const cells = FIELD_BY_KEY.get('cells')!;
  const current = FIELD_BY_KEY.get('charge_current_A')!;
  assert.equal(fieldFor(cells, 'LiPo', small).max, 6);
  assert.equal(fieldFor(cells, 'LiPo', big).max, 10);
  assert.equal(formatValue(fieldFor(cells, 'Pb', big), 15), '15S');
  assert.equal(fieldFor(current, 'LiPo', small).max, 40);
  assert.equal(fieldFor(current, 'NiZn', big).max, 30);
});

test('Duo exports leave out the settings the model lacks, so unchecked bytes do not block an import', () => {
  const other = syntheticDuoBak('406DUO');
  other[recordOffset(1) + 0x35] = 0x01;
  const target = parseBak(other);
  assert.equal(JSON.parse(exportJson(parseBak(syntheticDuoBak('406DUO')), { appVersion: 'test' })).memories[0].settings.show_charge, undefined);
  assert.deepEqual(applyJson(target, exportJson(parseBak(syntheticDuoBak('406DUO')), { appVersion: 'test' })), []);
  assert.deepEqual(applyCsv(target, exportCsv(parseBak(syntheticDuoBak('406DUO')))), []);
});

test('a Duo export leaves out voltages whose place on the Duos is not known', () => {
  const source = syntheticDuoBak();
  const target = parseBak(syntheticDuoBak());
  for (const b of [source, target.bytes]) b[RECORDS_OFFSET + 0x3d] = 3; // NiMH
  source[RECORDS_OFFSET + 0x78] ^= 1;
  const other = parseBak(source);
  assert.equal(JSON.parse(exportJson(other, { appVersion: 't' })).memories.find((m: { slot: number }) => m.slot === 0).settings.discharge_cutoff_mV, undefined);
  assert.deepEqual(applyJson(target, exportJson(other, { appVersion: 't' })), []);
  assert.deepEqual(applyCsv(target, exportCsv(other)), []);
});

test('the DX12 takes its manual\'s limits', () => {
  const dx12 = CHARGERS.find((c) => c.id === 'DX12')!;
  const limit = (key: string, type: string) => fieldFor(FIELD_BY_KEY.get(key)!, type, dx12);
  assert.equal(limit('cells', 'Pb').max, 20);
  assert.equal(limit('full_charge_mV', 'LiHV').max, 4450);
  assert.equal(limit('full_charge_mV', 'LiPo').max, 4350);
  assert.equal(limit('discharge_cutoff_mV', 'NiMH').max, 50000);
  assert.equal(limit('power_voltage_mV', 'Power').max, 50000);
  assert.equal(dx12.untried, undefined);
});

test('a DX12 is told by its header and takes 12 cells', () => {
  const bak = parseBak(syntheticDx12Bak());
  assert.equal(bak.charger.id, 'DX12');
  assert.equal(isKnownCharger(bak), true);
  setField(bak, 0, 'cells', 12);
  assert.deepEqual(unexpectedChanges(parseBak(syntheticDx12Bak()), bak), []);
  assert.throws(() => setField(bak, 0, 'cells', 13));
  assert.throws(() => setField(parseBak(syntheticBak()), 0, 'cells', 12));
});

test('a DX12 with another header version is never written as a DX12', () => {
  const bytes = syntheticDx12Bak();
  bytes[2] = 0x56;
  assert.equal(isKnownCharger(parseBak(bytes)), false);
});

test('the DX12 charger setup has its own power limits', () => {
  const bytes = syntheticSetupBak();
  bytes.set([0x0e, 0x76], 0);
  const bak = parseBak(bytes);
  setSystem(bak, 'ch1_charge_power_W', 1200);
  setSystem(bak, 'ch1_discharge_power_W', 50);
  assert.throws(() => setSystem(bak, 'ch1_charge_power_W', 1201));
  assert.throws(() => setSystem(parseBak(syntheticSetupBak()), 'ch1_discharge_power_W', 50));
  assert.deepEqual(unexpectedChanges(parseBak(bytes), bak), []);
});

test('a DX6 is told by its worked-out header, takes 6 cells and 32 A, and is marked untried', () => {
  const bytes = syntheticSetupBak();
  bytes.set([0xd2, 0x75], 0);
  const bak = parseBak(bytes);
  assert.equal(bak.charger.id, 'DX6');
  assert.equal(bak.charger.untried, true);
  assert.equal(isKnownCharger(bak), true);
  setField(bak, 0, 'cells', 6);
  setField(bak, 0, 'charge_current_A', 32);
  setSystem(bak, 'ch1_charge_power_W', 900);
  assert.throws(() => setField(bak, 0, 'cells', 7));
  assert.throws(() => setSystem(bak, 'ch1_charge_power_W', 901));
  assert.throws(() => setField(parseBak(syntheticBak()), 0, 'charge_current_A', 32));
});
