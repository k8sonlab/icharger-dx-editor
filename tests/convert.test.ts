import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIELD_BY_KEY } from '../src/core/fields.ts';
import { RECORDS_OFFSET, RECORD_SIZE, batteryType, getDisplayName, getField, parseBak } from '../src/core/bak.ts';
import { convert, planConversion } from '../src/core/convert.ts';
import { unexpectedChanges } from '../src/core/review.ts';
import { syntheticBak, syntheticDuoBak } from './helpers.ts';

const field = (key: string) => FIELD_BY_KEY.get(key)!;

/** A Duo file whose user memory charges at `raw` * 10 mA and has a byte nothing is known about. */
function duo(raw: number) {
  const b = syntheticDuoBak();
  const o = RECORDS_OFFSET + RECORD_SIZE; // slot 1
  b[o + 0x62] = raw & 0xff; b[o + 0x63] = raw >> 8;
  b[o + 0x70] = 0x12;
  return parseBak(b);
}

test('a converted memory is added to the DX8 file with the settings copied, and nothing else', () => {
  const source = duo(1234);
  const target = parseBak(syntheticBak());
  const out = convert(source, target, [1]);
  const slot = target.recordCount;
  assert.equal(out.recordCount, slot + 1);
  assert.equal(out.order.at(-1), slot);
  assert.equal(getDisplayName(out, slot).name, getDisplayName(source, 1).name);
  assert.equal(batteryType(out, slot), 'LiPo');
  assert.equal(getField(out, slot, field('charge_current_A')), 12.34);
  assert.equal(out.bytes[RECORDS_OFFSET + slot * RECORD_SIZE + 0x70], target.bytes[RECORDS_OFFSET + 0x70]);
  assert.deepEqual(unexpectedChanges(target, out), []);
  assert.deepEqual(out.bytes.subarray(0, 0x200), target.bytes.subarray(0, 0x200));
  assert.deepEqual(target.bytes, syntheticBak());
});

test('a value above the DX8 limit stops the memory', () => {
  const source = duo(4000);
  const target = parseBak(syntheticBak());
  assert.match(planConversion(source, target).find((c) => c.slot === 1)!.problems.join(), /Charge current 40\.00 A/);
  assert.throws(() => convert(source, target, [0, 1]), /outside what the DX8 takes/);
});

test('a DX8 memory can be added to each Duo, with the type number the Duo uses', () => {
  for (const model of ['406DUO', '4010DUO']) {
    const source = parseBak(syntheticBak());
    const target = parseBak(syntheticDuoBak(model));
    const out = convert(source, target, [1]);
    assert.equal(out.recordCount, target.recordCount + 1);
    assert.equal(batteryType(out, target.recordCount), 'LiPo');
    assert.equal(getField(out, target.recordCount, field('charge_current_A')), getField(source, 1, field('charge_current_A')));
    assert.deepEqual(unexpectedChanges(target, out), []);
  }
});

test('what the target charger does not have or take is refused with the reason', () => {
  const b = syntheticBak();
  const o = RECORDS_OFFSET + RECORD_SIZE; // slot 1
  b[o + 0x3e] = 8; // 8S
  assert.match(planConversion(parseBak(b), parseBak(syntheticDuoBak('406DUO'))).find((c) => c.slot === 1)!.problems.join(), /Cells 8S is outside what the 406 Duo takes/);
  assert.deepEqual(planConversion(parseBak(b), parseBak(syntheticDuoBak('4010DUO'))).find((c) => c.slot === 1)!.problems, []);
  b[o + 0x3d] = 4; // LTO
  assert.match(planConversion(parseBak(b), parseBak(syntheticDuoBak())).find((c) => c.slot === 1)!.problems.join(), /no LTO battery type/);
});

test('both files have to be ones the tool knows', () => {
  assert.throws(() => planConversion(duo(100), parseBak(syntheticDuoBak('406DUO', 'Jan  1 2030 00:00:00'))), /can edit/);
  assert.throws(() => planConversion(parseBak(syntheticBak()), parseBak(syntheticBak())), /Both files/);
  const unknown = syntheticBak();
  unknown[0] = 0;
  assert.throws(() => planConversion(parseBak(unknown), parseBak(syntheticDuoBak())), /does not know/);
});

test('a setting that is out of range but not in use does not stop the memory', () => {
  const source = duo(100);
  const o = RECORDS_OFFSET + RECORD_SIZE;
  source.bytes[o + 0x9c] = 4000 & 0xff; source.bytes[o + 0x9d] = 4000 >> 8; // 40 A, with regeneration off
  const target = parseBak(syntheticBak());
  assert.match(planConversion(source, target).find((c) => c.slot === 1)!.notes.join(), /not in use/);
  assert.doesNotThrow(() => convert(source, target, [1]));
});

test('a value over the limit is refused even when the template holds the same one', () => {
  const source = duo(4000);
  const b = syntheticBak();
  b[RECORDS_OFFSET + 0x62] = 4000 & 0xff; b[RECORDS_OFFSET + 0x63] = 4000 >> 8; // the DX8 LiPo template
  assert.match(planConversion(source, parseBak(b)).find((c) => c.slot === 1)!.problems.join(), /Charge current 40\.00 A/);
});

test('the type byte is the target charger\'s own where the numbers differ', () => {
  const b = syntheticBak();
  b[RECORDS_OFFSET + RECORD_SIZE + 0x3d] = 5; // NiMH on a DX8
  for (const model of ['406DUO', '4010DUO']) {
    const t = syntheticDuoBak(model);
    t[RECORDS_OFFSET + 0x3d] = 3; // NiMH on a Duo
    const target = parseBak(t);
    const out = convert(parseBak(b), target, [1]);
    assert.equal(batteryType(out, target.recordCount), 'NiMH');
    assert.equal(out.bytes[RECORDS_OFFSET + target.recordCount * RECORD_SIZE + 0x3d], 3);
  }
});
