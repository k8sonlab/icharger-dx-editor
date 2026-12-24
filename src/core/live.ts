// What a channel is doing, told from its run status over time. Browser-safe, no Node-only APIs.
//
// Seen on a DX12 (firmware 1.19): 0 ready, 1 a program is open but nothing runs, 7 charging, 13 discharging, 17 balance only, 2 and 5 checks before a
// program begins, 40 ended by itself (seen on a DX8), 41 stopped by an error. The error code stays after that, also in the next run, so only 41 tells. Status 1
// comes both for a moment after a start and after a stop, so it only has a meaning together with what came before.

import type { ChannelStatus } from './usb.ts';

export type RunState = 'ready' | 'starting' | 'running' | 'stopped' | 'finished' | 'open'; // open: status 1, and what came before is not known

export interface Seen { state: RunState; since: number; at: number } // since: when the state began; at: the last look

const STARTING_MS = 5000; // a start took one to two seconds
const FRESH_MS = 5000; // after a longer pause between two looks, anything may have happened

/** The charger ended the program with an error, which waits on its screen. A stop dismisses it. */
export const hasFailed = (c: ChannelStatus) => c.run === 41;
/** Status 1 without current: a program is open, but nothing runs. */
export const isOpen = (c: ChannelStatus) => c.run === 1 && c.currentA === 0;
/** The charger shows a question and waits for the answer. Its number is in `question`. */
export const isAsking = (c: ChannelStatus) => c.question > 0; // seen at status 11 and 12, up to a second after the status

/** The program came to its end by itself. The results wait on the charger's screen. */
export const hasFinished = (c: ChannelStatus) => c.run === 40;

/** The questions whose number is known. Only the number comes over USB, not the text or the values shown with it. */
export const QUESTION: Readonly<Record<number, string>> = {
  1: 'Regenerative discharge. This type of input does not support it. Yes discharges normally instead, No stops.',
  18: 'Check cells. The charger cannot tell the number of cells for sure, for example without a balance lead. Yes runs with the number set in the memory.',
};

export const isReady = (c: ChannelStatus) => c.run === 0 && c.currentA === 0;

export function follow(before: Seen | null, c: ChannelStatus, now: number): Seen {
  const prev = before && now - before.at <= FRESH_MS ? before : null;
  let state: RunState;
  if (isReady(c)) state = 'ready';
  else if (hasFinished(c)) state = 'finished';
  else if (!isOpen(c)) state = 'running';
  else if (prev?.state === 'running' || prev?.state === 'stopped' || prev?.state === 'finished') state = 'stopped';
  else if (prev?.state === 'ready' || (prev?.state === 'starting' && now - prev.since < STARTING_MS)) state = 'starting';
  else state = 'open';
  return { state, since: prev?.state === state ? prev.since : now, at: now };
}

/** Results may be cleared only when it is sure that nothing is about to start. */
export const canClear = (s: Seen, now: number) => s.state === 'stopped' || s.state === 'finished' || (s.state === 'open' && now - s.since >= STARTING_MS);

// What limits the current, by the control status number: the name on the charger's screen and the meaning.
// The order is the DX8 manual's table "Status Indication of Channel Control", left column and then right. The owner read
// 0, 2, 3 and 4 off a screen (2026-12-24), which fits it. The others were not seen, so they show their number too.
const CONTROL: Readonly<Record<number, string>> = {
  0: '', // the screen shows nothing
  1: 'O.CV (1): holding the output voltage',
  2: 'B.CV: holding the cell voltage',
  3: 'O.CC: holding the output current',
  4: 'C.CP: at the charger\u2019s power limit',
  5: 'C.TP (5): less power because of temperature',
  6: 'I.CV (6): holding the input voltage',
  7: 'I.CC (7): at the input current limit',
  8: 'I.CP (8): at the input power limit',
  9: 'O.AP (9): at the total output power limit',
  10: 'O.BV (10): channel voltages out of balance',
  11: 'O.BC (11): channel currents out of balance',
  12: 'O.PC (12): at the channel power limit',
};

/** Empty when the screen shows nothing for the number. */
export const controlText = (control: number) => CONTROL[control] ?? `control ${control}`;

/** As on the charger: 1:15, or 1:02:03 from an hour. */
export function timeText(seconds: number): string {
  const s = Math.floor(seconds);
  const two = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

export function stateText(s: Seen, c: ChannelStatus): string {
  if (s.state === 'ready') return 'Ready';
  if (s.state === 'starting') return 'Starting';
  if (s.state === 'stopped') return 'Stopped';
  if (s.state === 'finished') return 'Finished';
  if (s.state === 'open') return 'Not running';
  if (c.run === 17) return 'Balancing only'; // before the current: balancing moves some
  if (c.currentA > 0) return 'Charging';
  if (c.currentA < 0) return 'Discharging';
  if (hasFailed(c)) return 'Error';
  if (isAsking(c)) return 'Waiting for an answer';
  if ([2, 5, 11, 12, 14].includes(c.run)) return 'Starting';
  return c.run === 7 ? 'Charging' : c.run === 13 ? 'Discharging' : `Status ${c.run}`;
}
