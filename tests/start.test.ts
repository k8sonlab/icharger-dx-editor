import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBak, setField } from '../src/core/bak.ts';
import { beyond, canBeStarted, planStart, type Program } from '../src/core/start.ts';
import type { ChannelStatus } from '../src/core/usb.ts';
import { syntheticBak } from './helpers.ts';

const live = (outputV: number, over: Partial<ChannelStatus> = {}): ChannelStatus => ({ run: 0, error: 0, inputV: 12, outputV, currentA: 0, capacityMAh: 0, internalC: 25, externalC: 25, cellsMV: [], question: 0, timeS: 0, powerW: 0, cellsMOhm: [], packMOhm: 0, lineMOhm: 0, balancing: false, cellsBalancing: [], cycles: 0, control: 0, ...over });

function memory(fields: Record<string, number> = {}) {
  const bak = parseBak(syntheticBak());
  const all = { cells: 1, capacity_mAh: 1000, charge_current_A: 0.5, discharge_current_A: 1, full_charge_mV: 4200, storage_mV: 3850, discharge_cutoff_mV: 3500, regen_mode: 0, channel_mode: 0, ...fields };
  for (const [k, v] of Object.entries(all)) setField(bak, 0, k, v);
  return bak;
}
const plan = (program: Program, now: ChannelStatus, fields?: Record<string, number>) => planStart(memory(fields), 0, program, now);
const refused = (p: ReturnType<typeof plan>, why: RegExp) => assert.ok(p.problems.some((x) => why.test(x)), JSON.stringify(p.problems));

test('Start: each program shows its own settings and allows only its own direction', () => {
  const charge = plan('charge', live(3.9));
  assert.deepEqual(charge.problems, []);
  assert.ok(charge.rows.some(([k, v]) => k === 'Charge to' && v === '4.20 V per cell'));
  assert.deepEqual([charge.limits.chargeA, charge.limits.dischargeA], [0.5, 0]);
  const discharge = plan('discharge', live(3.9));
  assert.deepEqual(discharge.problems, []);
  assert.ok(discharge.rows.some(([k, v]) => k === 'Discharge to' && v === '3.50 V per cell'));
  assert.deepEqual([discharge.limits.chargeA, discharge.limits.dischargeA], [0, 1]);
  assert.match(plan('storage', live(3.9)).notes.join(), /will be discharged/);
  assert.match(plan('storage', live(3.7)).notes.join(), /will be charged/);
});

test('Start: refused when the battery does not fit the memory', () => {
  refused(plan('charge', live(0)), /No battery voltage/);
  refused(plan('charge', live(3.9), { cells: 0 }), /Auto/);
  refused(plan('charge', live(3.9), { cells: 4 }), /3.90 V does not fit a LiPo battery with 4 cells/);
  refused(plan('charge', live(7.8)), /does not fit a LiPo battery with 1 cell$/);
  refused(plan('charge', live(12.6, { cellsMV: [4200, 4200, 4200] }), { cells: 4 }), /balance lead shows 3 cells/);
  assert.match(plan('charge', live(15.6), { cells: 4 }).notes.join(), /No balance lead/);
  refused(plan('discharge', live(3.4)), /already at or below/);
});

test('Start: with Cells on Auto the balance lead gives the number', () => {
  const p = plan('charge', live(11.6, { cellsMV: [3850, 3900, 3860] }), { cells: 0 });
  assert.deepEqual(p.problems, []);
  assert.deepEqual([p.cells, p.counted, p.limits.maxV], [3, true, 13.2]);
  assert.ok(p.rows.some(([k, v]) => k === 'Cells' && v === '3S, counted from the balance lead'));
  assert.ok(p.rows.some(([k, v]) => k === 'Measured now' && v === '11.60 V, 3.87 V per cell'));
  // a cell that is not read, a cell far off, and no lead at all
  refused(plan('charge', live(11.6, { cellsMV: [3850, 3900] }), { cells: 0 }), /does not add up/);
  refused(plan('charge', live(11.6, { cellsMV: [4500, 3900, 3200] }), { cells: 0 }), /Cell 1 reads 4.50 V/);
  refused(plan('charge', live(11.6), { cells: 0 }), /no balance lead/);
});

test('Start: refused for what can only be done on the charger', () => {
  refused(plan('charge', live(3.9), { channel_mode: 1 }), /synchronous/);
  refused(plan('discharge', live(3.9), { regen_mode: 2 }), /other channel/);
  assert.deepEqual(plan('charge', live(3.9), { regen_mode: 2 }).problems, []);
  assert.match(plan('discharge', live(3.9), { regen_mode: 1 }).notes.join(), /goes back to the input/);
  const power = memory();
  power.bytes[0x1200 + 0x3d] = 9;
  assert.equal(canBeStarted(power, 0), false);
  assert.equal(planStart(power, 0, 'charge', live(3.9)).problems.length, 1);
});

test('Start: what stops a running channel', () => {
  const limits = { chargeA: 0.5, dischargeA: 0, maxV: 4.4 };
  assert.equal(beyond(limits, live(4.0, { run: 7, currentA: 0.5 })), null);
  assert.match(beyond(limits, live(4.0, { currentA: 0.8 }))!, /charge current/);
  assert.match(beyond(limits, live(4.0, { currentA: -0.3 }))!, /discharges instead/);
  assert.match(beyond({ ...limits, chargeA: 0, dischargeA: 1 }, live(4.0, { currentA: 0.3 }))!, /charges instead/);
  assert.match(beyond(limits, live(4.5))!, /voltage/);
  assert.match(beyond(limits, live(4.0, { run: 41, error: 4 }))!, /error 4$/);
  assert.match(beyond(limits, live(0, { run: 41, error: 1280 }))!, /no battery/);
  assert.equal(beyond(limits, live(4.0, { run: 7, currentA: 0.5, error: 1280 })), null); // left from an earlier run
});
