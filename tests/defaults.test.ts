import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RECORDS_OFFSET, RECORD_SIZE, listRecords, parseBak } from '../src/core/bak.ts';
import { isKnownCharger, layoutProblems } from '../src/core/review.ts';
import { getSystem, systemProblem } from '../src/core/system.ts';
import { dx8Defaults } from '../web/defaults/dx8.ts';

test('DX8 defaults file: built-ins only, nothing of its owner left', () => {
  const bak = parseBak(dx8Defaults());
  assert.deepEqual(bak.warnings, []);
  assert.deepEqual(layoutProblems(bak), []);
  assert.ok(isKnownCharger(bak));
  assert.equal(bak.recordCount, 10);
  assert.ok(listRecords(bak).every((r) => r.builtIn));
  assert.ok(bak.bytes.subarray(6, 0x50).every((b) => b === 0));
  assert.ok(bak.bytes.subarray(RECORDS_OFFSET + 10 * RECORD_SIZE).every((b) => b === 0xff));
  for (const d of bak.charger.system!) assert.equal(systemProblem(d, getSystem(bak.bytes, d)), null, d.key);
});
