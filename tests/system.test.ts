import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeOffset, parseBak, setSystem } from '../src/core/bak.ts';
import { DX8_SYSTEM, getSystem, systemProblem, systemSize } from '../src/core/system.ts';
import { isKnownCharger, listChanges, unexpectedChanges } from '../src/core/review.ts';
import { applyJson, exportJson } from '../src/core/json.ts';
import { syntheticDuoBak, syntheticSetupBak } from './helpers.ts';

const field = (key: string) => DX8_SYSTEM.find((d) => d.key === key)!;

test('setup table: unique keys, inside the block, no overlaps', () => {
  assert.equal(new Set(DX8_SYSTEM.map((d) => d.key)).size, DX8_SYSTEM.length);
  const used = new Set<number>();
  for (const d of DX8_SYSTEM) {
    for (let i = d.offset; i < d.offset + systemSize(d); i++) {
      assert.ok(i >= 0x200 && i < 0x2b4 && !used.has(i), d.key);
      used.add(i);
    }
  }
});

test('reads the defaults from the manual', () => {
  const { bytes } = parseBak(syntheticSetupBak());
  for (const d of DX8_SYSTEM) assert.equal(systemProblem(d, getSystem(bytes, d)), null, d.key);
  assert.equal(getSystem(bytes, field('temp_shut_down_C')), 80);
  assert.equal(getSystem(bytes, field('temp_power_reduce_C')), -10);
  assert.equal(getSystem(bytes, field('input4_current_A')), 65);
});

test('writes only the setting asked for, and lists it', () => {
  const before = parseBak(syntheticSetupBak());
  const after = parseBak(syntheticSetupBak());
  setSystem(after, 'input2_low_voltage_V', 13.2);
  setSystem(after, 'temp_power_reduce_C', -15);
  setSystem(after, 'input1_regen_capacity_mAh', 100000);
  assert.equal(getSystem(after.bytes, field('input2_low_voltage_V')), 13.2);
  assert.equal(getSystem(after.bytes, field('temp_power_reduce_C')), -15);
  assert.equal(getSystem(after.bytes, field('input1_regen_capacity_mAh')), 100000);
  assert.deepEqual(unexpectedChanges(before, after), []);
  assert.deepEqual(listChanges(before, after).map((c) => `${c.label}|${c.from}|${c.to}`), [
    'Temp. & fans: Power reduce|-10.0 °C|-15.0 °C',
    'Input limit, source 1: Regen. capacity limit|Ignore|100000 mAh',
    'Input limit, source 2: Low voltage limit|10.0 V|13.2 V',
  ]);
});

test('refuses out of range, read-only and unmapped bytes', () => {
  const bak = parseBak(syntheticSetupBak());
  assert.throws(() => setSystem(bak, 'input1_current_A', 66), /between/);
  assert.throws(() => setSystem(bak, 'partiality', 3), /choices/);
  assert.throws(() => setSystem(bak, 'language', 2), /between/);
  assert.throws(() => setSystem(bak, 'usb_pd', 0.5), /choices/);
  const stray = parseBak(syntheticSetupBak());
  stray.bytes[0x28a] = 1;
  stray.bytes[0x22c] = 1;
  assert.deepEqual(unexpectedChanges(parseBak(syntheticSetupBak()), stray), [0x22c, 0x28a]);
  assert.match(describeOffset(0x202, 3, stray.charger), /temp_shut_down_C/);
  assert.match(describeOffset(0x208, 3, parseBak(syntheticDuoBak()).charger), /UNMAPPED/);
});

test('the switches and language sit where the single-setting backups put them', () => {
  const bak = parseBak(syntheticSetupBak());
  setSystem(bak, 'anti_spark', 1);
  setSystem(bak, 'usb_pd', 1);
  setSystem(bak, 'language', 1);
  setSystem(bak, 'partiality', 1);
  setSystem(bak, 'lcd_brightness', 0);
  setSystem(bak, 'lcd_contrast', 6);
  assert.deepEqual([bak.bytes[0x280], bak.bytes[0x20e], bak.bytes[0x20c]], [1, 0, 6]);
  assert.deepEqual([bak.bytes[0x294], bak.bytes[0x208], bak.bytes[0x228]], [1, 1, 1]);
  assert.deepEqual(unexpectedChanges(parseBak(syntheticSetupBak()), bak), []);
});

test('beep tones and temperature unit', () => {
  const bak = parseBak(syntheticSetupBak());
  setSystem(bak, 'temp_unit', 1);
  setSystem(bak, 'temp_shut_down_C', 70); // still Celsius in the file
  setSystem(bak, 'done_beep_length', 3);
  setSystem(bak, 'alarm_tone', 1);
  setSystem(bak, 'done_tone_volume', 9);
  assert.deepEqual([0x200, 0x216, 0x21c, 0x226].map((at) => bak.bytes[at]), [1, 3, 1, 9]);
});

test('a DX8 is still recognised after loading a configuration has changed later header bytes', () => {
  const bytes = syntheticSetupBak();
  bytes.set([0xff, 0x0f, 0, 0, 0, 0], 6);
  assert.equal(isKnownCharger(parseBak(bytes)), true);
  bytes[2] = 0x56; // another version number
  assert.equal(isKnownCharger(parseBak(bytes)), false);
});

test('the Duos have no charger setup', () => {
  assert.throws(() => setSystem(parseBak(syntheticDuoBak()), 'input1_current_A', 10), /Unknown setting/);
});

test('JSON carries the charger setup, and an unedited export changes nothing', () => {
  const bak = parseBak(syntheticSetupBak());
  const text = exportJson(bak, { appVersion: 't' });
  assert.equal(JSON.parse(text).setup.input1_current_A, 65);
  assert.deepEqual(applyJson(bak, text), []);
  assert.deepEqual(bak.bytes, parseBak(syntheticSetupBak()).bytes);

  const data = JSON.parse(text);
  data.setup.fan_off_delay_min = 4;
  assert.deepEqual(applyJson(bak, JSON.stringify(data)), [{ slot: null, column: 'fan_off_delay_min', from: '2', to: '4' }]);
  assert.equal(getSystem(bak.bytes, field('fan_off_delay_min')), 4);

  data.setup.input1_current_A = 99;
  assert.throws(() => applyJson(bak, JSON.stringify(data)), /between/);
  assert.equal(JSON.parse(exportJson(parseBak(syntheticDuoBak()), { appVersion: 't' })).setup, undefined);
});
