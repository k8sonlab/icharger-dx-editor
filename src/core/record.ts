// The record of one run on a channel, built from the live values as they are read. Browser-safe, no Node-only APIs.

import type { ChannelStatus } from './usb.ts';

export interface Sample {
  timeS: number; // the charger's own run time
  at: number; // when it was read, in ms
  voltageV: number;
  currentA: number; // negative while discharging
  capacityMAh: number;
  internalC: number;
  externalC: number; // 0 without a sensor
  cellsMV: number[];
  balancing: boolean[]; // one for each of cellsMV
  link: number; // which connection it was read over: a line is not drawn from one to the next
  ended?: boolean; // the run was seen to be over after this sample
}

export type Recording = readonly Sample[];

const SAME_RUN_S = 15; // how far the charger's run time and this computer's clock may drift apart between two samples
export const MAX_SAMPLES = 20_000; // over five hours at one a second; a longer run keeps every other sample, but all balancing

/** A channel that is ready, stopped, finished or has failed: no program runs on it. */
const isOver = (c: ChannelStatus) => c.currentA === 0 && [0, 1, 40, 41].includes(c.run);

/** Whether the values belong to a run that is going on: the ones left from the last run do not count. */
export const isLive = (c: ChannelStatus) => c.timeS > 0 && !isOver(c) && (c.run === 7 || c.run === 13 || c.currentA !== 0 || c.balancing);

/**
 * The record with these values added. A new run starts a new record: its run time does not follow on from the last
 * sample, or the run before it was seen to end. After a dropped connection the same run goes on, with a gap. Returns the old
 * record when there is nothing to add.
 */
export function addSample(rec: Recording, c: ChannelStatus, now: number, link = 0): Recording {
  const last = rec.at(-1);
  if (!isLive(c)) return last && !last.ended && isOver(c) ? [...rec.slice(0, -1), { ...last, ended: true }] : rec;
  const ran = last ? c.timeS - last.timeS : 0;
  const same = last !== undefined && !last.ended && ran >= 0 && Math.abs(ran - (now - last.at) / 1000) <= SAME_RUN_S;
  if (same && ran === 0 && last.link === link) return rec;
  const sample: Sample = {
    timeS: c.timeS, at: now, voltageV: c.outputV, currentA: c.currentA, capacityMAh: c.capacityMAh,
    internalC: c.internalC, externalC: c.externalC, cellsMV: [...c.cellsMV], balancing: [...c.cellsBalancing], link,
  };
  if (!same) return [sample];
  const kept = rec.length >= MAX_SAMPLES ? thin(rec) : rec;
  return [...kept, sample];
}

/** Every other sample. A dropped one passes its balancing on to the one before it, unless that is in another minute. */
function thin(rec: Recording): Recording {
  const minute = (s: Sample) => Math.floor(s.timeS / 60);
  return rec.flatMap((s, i) => {
    if (i % 2) {
      const before = rec[i - 1]!;
      const lost = s.balancing.some((on, n) => on && (minute(s) !== minute(before) || n >= before.balancing.length));
      return lost ? [s] : [];
    }
    const next = rec[i + 1];
    if (!next || minute(next) !== minute(s)) return [s];
    return [{ ...s, balancing: s.balancing.map((on, n) => on || next.balancing[n] === true) }];
  });
}

/** Highest minus lowest cell, or null for fewer than two cells. */
/** For each sample, the stretch it belongs to: a new one starts after a pause longer than this, or on another connection. */
export function stretches(rec: Recording, pauseS: number): number[] {
  let n = 0;
  return rec.map((s, i) => (i && (s.timeS - rec[i - 1]!.timeS > pauseS || s.link !== rec[i - 1]!.link) ? ++n : n));
}

export const cellDifference = (s: Sample) => (s.cellsMV.length > 1 ? Math.max(...s.cellsMV) - Math.min(...s.cellsMV) : null);

export interface Minute { minute: number; balancing: boolean[] } // of the charger's run time

/** For each minute with a sample, which cells were balanced at some moment of it. */
export function balancingByMinute(rec: Recording): Minute[] {
  const out: Minute[] = [];
  for (const s of rec) {
    const minute = Math.floor(s.timeS / 60);
    let last = out.at(-1);
    if (!last || last.minute !== minute) out.push(last = { minute, balancing: [] });
    for (let i = 0; i < s.cellsMV.length; i++) last.balancing[i] = last.balancing[i] === true || s.balancing[i] === true;
  }
  return out;
}

export function recordingCsv(rec: Recording): string {
  const cells = rec.reduce((n, s) => Math.max(n, s.cellsMV.length), 0);
  const head = ['time_s', 'voltage_V', 'current_A', 'capacity_mAh', 'charger_C', 'sensor_C', ...Array.from({ length: cells }, (_, i) => `cell${i + 1}_mV`), ...Array.from({ length: cells }, (_, i) => `cell${i + 1}_balancing`)];
  const rows = rec.map((s) => [s.timeS.toFixed(1), s.voltageV.toFixed(3), s.currentA.toFixed(2), s.capacityMAh, s.internalC.toFixed(1),
    s.externalC ? s.externalC.toFixed(1) : '', ...Array.from({ length: cells }, (_, i) => s.cellsMV[i] ?? ''),
    ...Array.from({ length: cells }, (_, i) => (i < s.balancing.length ? Number(s.balancing[i]) : ''))]);
  return [head, ...rows].map((r) => r.join(',')).join('\r\n') + '\r\n';
}
