// Backups in which a memory was deleted on the charger: its slot is missing from the list.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ORDER_OFFSET, RECORDS_OFFSET, RECORD_SIZE, addMemory, deleteMemory, describeOffset, getDisplayName, insertMemory, listRecords, moveInOrder, parseBak, recordOffset, removeAddedMemory, setField } from '../src/core/bak.ts';
import { applyCsv, exportCsv } from '../src/core/csv.ts';
import { applyJson, exportJson } from '../src/core/json.ts';
import { convert } from '../src/core/convert.ts';
import { layoutProblems, listChanges, unexpectedChanges } from '../src/core/review.ts';
import { syntheticBak, syntheticDuoBak } from './helpers.ts';

/** Slots 0 LiPo, 2 LiFe and 3 Third. Slot 1 was deleted; its record is still there. */
function gapBytes(base = syntheticBak()): Uint8Array {
  const bak = parseBak(base);
  addMemory(bak, 1, 'Third');
  bak.bytes.set([3, 0, 3, 0, 2, 0xff], ORDER_OFFSET);
  return bak.bytes;
}

test('gaps: the file opens without problems and lists the right memories', () => {
  const bak = parseBak(gapBytes());
  assert.deepEqual(bak.warnings, []);
  assert.deepEqual(layoutProblems(bak), []);
  assert.deepEqual(listRecords(bak).map((r) => [r.slot, r.name, r.builtIn]), [[0, 'LiPo', true], [2, 'LiFe', true], [3, 'Third', false]]);
  assert.throws(() => setField(bak, 1, 'capacity_mAh', 1000), /no memory in it/);
  assert.match(describeOffset(recordOffset(1) + 0x28, bak.order), /not in the list/);
  assert.doesNotMatch(describeOffset(recordOffset(3) + 0x28, bak.order), /not in the list/);
});

test('gaps: a list that names a memory twice, or one with nothing in it, is still damaged', () => {
  for (const list of [[3, 0, 3, 3, 2], [3, 0, 3, 0, 64], [3, 0, 3, 0, 40]]) {
    const bytes = gapBytes();
    bytes.set(list, ORDER_OFFSET);
    assert.notDeepEqual(layoutProblems(parseBak(bytes)), []);
  }
});

test('gaps: exports round trip byte for byte, and import reaches the right memory', () => {
  const bytes = gapBytes();
  const bak = parseBak(bytes);
  const json = exportJson(bak, { appVersion: '0' });
  assert.deepEqual(applyJson(bak, json), []);
  assert.deepEqual(applyCsv(bak, exportCsv(bak)), []);
  assert.deepEqual(bak.bytes, bytes);
  const data = JSON.parse(json);
  data.memories.find((m: { slot: number }) => m.slot === 3).settings.capacity_mAh = 1234;
  assert.deepEqual(applyJson(bak, JSON.stringify(data)).map((c) => [c.slot, c.to]), [[3, '1234']]);
  data.memories[0].slot = 1;
  assert.throws(() => applyJson(bak, JSON.stringify(data)), /Invalid or repeated slot "1"/);
  assert.throws(() => applyCsv(bak, 'slot,name\n1,Gone\n'), /invalid slot "1"/);
  assert.throws(() => applyCsv(bak, 'slot,name\n,Gone\n'), /invalid slot ""/);
});

test('gaps: edits, moves and new memories pass the safety check and are listed', () => {
  const before = parseBak(gapBytes());
  const after = parseBak(before.bytes);
  setField(after, 3, 'capacity_mAh', 1234);
  moveInOrder(after, 3, 2);
  assert.deepEqual(unexpectedChanges(before, after), []);
  assert.deepEqual(listChanges(before, after).map((c) => [c.memory, c.label]), [['Third', 'Setup: Capacity'], ['Third', 'Place in list']]);
  assert.equal(addMemory(after, 0, 'Filled'), 1, 'the first free slot is used');
  assert.deepEqual(unexpectedChanges(before, after), []);
  assert.deepEqual(layoutProblems(parseBak(after.bytes)), []);
  assert.ok(listChanges(before, after).some((c) => c.memory === 'Filled' && c.label === 'New memory'));
  assert.equal(addMemory(after, 0, 'Next', [4]), 5, 'a slot to avoid is left free');
});

test('gaps: a change in a deleted record, or a memory that disappears, is caught', () => {
  const before = parseBak(gapBytes());
  const stray = parseBak(before.bytes);
  stray.bytes[recordOffset(1) + 0x28]! ^= 1;
  assert.deepEqual(unexpectedChanges(before, stray), [recordOffset(1) + 0x28]);
  const gone = parseBak(before.bytes);
  deleteMemory(gone, 3);
  assert.ok(unexpectedChanges(before, gone).length > 0);
  assert.deepEqual(listChanges(before, gone).map((c) => [c.memory, c.label]), [['Third', 'Deleted']]);
});

test('gaps: removing new memories gives back the file as opened', () => {
  const before = parseBak(gapBytes());
  const bak = parseBak(before.bytes);
  const [a, b, c] = ['A', 'B', 'C'].map((n) => addMemory(bak, 0, n));
  assert.deepEqual([a, b, c], [1, 4, 5]);
  assert.deepEqual([...removeAddedMemory(bak, before, 1)], [[4, 1], [5, 4]]);
  assert.deepEqual([1, 4].map((s) => getDisplayName(bak, s).name), ['B', 'C']);
  assert.throws(() => removeAddedMemory(bak, before, 3), /added since/);
  removeAddedMemory(bak, before, 4);
  removeAddedMemory(bak, before, 1);
  assert.deepEqual(bak.bytes, before.bytes);
  assert.deepEqual(bak.order, before.order);
});

test('gaps: deleting changes only the list, and inserting undoes it', () => {
  const bak = parseBak(syntheticBak());
  const start = Uint8Array.from(bak.bytes);
  const record = bak.bytes.slice(recordOffset(1), recordOffset(2));
  assert.throws(() => deleteMemory(bak, 0), /Built-in/);
  deleteMemory(bak, 1);
  const expected = Uint8Array.from(start);
  expected.set([2, 0, 0, 2, 0xff], ORDER_OFFSET);
  assert.deepEqual(bak.bytes, expected);
  assert.throws(() => insertMemory(bak, 0, record, 0), /not free/);
  insertMemory(bak, 1, record, 0);
  assert.deepEqual(bak.bytes, start);
});

test('gaps: memories convert from and into a backup that has them', () => {
  const source = parseBak(gapBytes(syntheticDuoBak()));
  const target = parseBak(gapBytes());
  const out = convert(source, target, [3]);
  assert.deepEqual(out.order, [3, 0, 2, 1]);
  assert.equal(getDisplayName(out, 1).name, 'Third');
  assert.equal(out.bytes[RECORDS_OFFSET + RECORD_SIZE], 0xaa);
});
