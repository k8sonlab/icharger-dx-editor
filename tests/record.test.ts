import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_SAMPLES, addSample, balancingByMinute, stretches, cellDifference, recordingCsv, type Recording } from '../src/core/record.ts';
import type { ChannelStatus } from '../src/core/usb.ts';

const status = (timeS: number, over: Partial<ChannelStatus> = {}): ChannelStatus => ({
  run: 7, error: 0, inputV: 12, outputV: 3.8, currentA: 1, capacityMAh: 5, internalC: 30, externalC: 0, cellsMV: [3800, 3812],
  question: 0, timeS, powerW: 3.8, cellsMOhm: [0, 0], packMOhm: 0, lineMOhm: 0, balancing: false, cellsBalancing: [false, true], cycles: 0, control: 0, ...over,
});

test('record: only a running channel is recorded, not what is left from the last run', () => {
  const empty: Recording = [];
  assert.equal(addSample(empty, status(0), 0), empty);
  assert.equal(addSample(empty, status(90, { run: 0, currentA: 0 }), 0), empty);
  assert.equal(addSample(empty, status(90, { run: 40, currentA: 0 }), 0), empty);
  assert.equal(addSample(empty, status(90, { run: 13, currentA: -1 }), 0).length, 1);
});

test('record: a run goes on after a gap, and a new run starts over', () => {
  let rec = addSample([], status(10), 10_000);
  rec = addSample(rec, status(11), 11_000);
  assert.equal(addSample(rec, status(11), 12_000), rec); // the same reading twice
  rec = addSample(rec, status(311), 311_500); // five minutes without a connection
  assert.deepEqual(rec.map((s) => s.timeS), [10, 11, 311]);
  assert.deepEqual(addSample(rec, status(2), 320_000).map((s) => s.timeS), [2]); // the run time began again
  assert.deepEqual(addSample(rec, status(400), 3_600_000).map((s) => s.timeS), [400]); // a later run, seen only when further along
});

test('record: a very long run is thinned out, and keeps its ends', () => {
  let rec: Recording = [];
  for (let t = 1; t <= MAX_SAMPLES + 1; t++) rec = addSample(rec, status(t), t * 1000);
  assert.ok(rec.length <= MAX_SAMPLES);
  assert.deepEqual([rec[0]!.timeS, rec.at(-1)!.timeS], [1, MAX_SAMPLES + 1]);
});

test('record: CSV and the difference between cells', () => {
  const rec = addSample(addSample([], status(1.5), 1500), status(2.5, { cellsMV: [], cellsBalancing: [], externalC: 21.25 }), 2500);
  assert.equal(cellDifference(rec[0]!), 12);
  assert.equal(cellDifference(rec[1]!), null);
  assert.equal(recordingCsv(rec), 'time_s,voltage_V,current_A,capacity_mAh,charger_C,sensor_C,cell1_mV,cell2_mV,cell1_balancing,cell2_balancing\r\n1.5,3.800,1.00,5,30.0,,3800,3812,0,1\r\n2.5,3.800,1.00,5,30.0,21.3,,,,\r\n');
});

test('record: balancing by minute lights a cell that balanced at any moment of it', () => {
  let rec = addSample([], status(58, { cellsBalancing: [false, false] }), 58_000);
  rec = addSample(rec, status(61, { cellsBalancing: [true, false] }), 61_000);
  rec = addSample(rec, status(62, { cellsBalancing: [false, false] }), 62_000);
  rec = addSample(rec, status(200, { cellsBalancing: [false, true] }), 200_000);
  assert.deepEqual(balancingByMinute(rec), [{ minute: 0, balancing: [false, false] }, { minute: 1, balancing: [true, false] }, { minute: 3, balancing: [false, true] }]);
});

test('record: thinning a long run keeps every minute that balanced', () => {
  let rec: Recording = [];
  // Cell 1 balances in one reading only, at an odd position.
  for (let t = 1; t <= MAX_SAMPLES + 1; t++) rec = addSample(rec, status(t, { cellsBalancing: [t === 1000, false] }), t * 1000);
  assert.ok(rec.length < MAX_SAMPLES);
  assert.deepEqual(balancingByMinute(rec).filter((m) => m.balancing[0]).map((m) => m.minute), [16]);
});

test('record: stretches are split at long pauses only', () => {
  let rec: Recording = [];
  for (const t of [1, 61, 121, 300, 301]) rec = addSample(rec, status(t), t * 1000);
  assert.deepEqual(stretches(rec, 90), [0, 0, 0, 1, 1]);
});

test('record: a run seen to end is not carried on, and a new connection leaves a gap', () => {
  const rec = addSample(addSample([], status(1), 1000, 1), status(2), 2000, 1);
  const over = addSample(rec, status(2, { run: 1, currentA: 0 }), 2200, 1);
  assert.equal(over.length, 2);
  assert.deepEqual(addSample(over, status(2.5), 2500, 1).map((s) => s.timeS), [2.5]);
  assert.deepEqual(stretches(addSample(rec, status(30), 30_000, 2), 90), [0, 0, 1]);
});

test('record: a finished run is over although a cell still shows as balancing', () => {
  const rec = addSample([], status(1), 1000);
  const over = addSample(rec, status(2, { run: 40, currentA: 0, balancing: true }), 2000);
  assert.equal(over.length, 1);
  assert.equal(over[0]!.ended, true);
});

test('record: thinning keeps balancing that follows a reading without cells', () => {
  let rec: Recording = [];
  for (let t = 1; t <= MAX_SAMPLES + 1; t++) {
    const over = t === 999 ? { cellsMV: [], cellsBalancing: [] } : { cellsBalancing: [t === 1000, false] };
    rec = addSample(rec, status(t, over), t * 1000);
  }
  assert.deepEqual(balancingByMinute(rec).filter((m) => m.balancing[0]).map((m) => m.minute), [16]);
});
