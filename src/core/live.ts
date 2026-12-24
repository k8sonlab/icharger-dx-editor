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
// 0, 2, 3 and 4 off a screen (2026-12-24), which fits it, and said to take the order as right for the others.
const CONTROL: Readonly<Record<number, string>> = {
  0: '', // the screen shows nothing
  1: 'O.CV: holding the output voltage',
  2: 'B.CV: holding the cell voltage',
  3: 'O.CC: holding the output current',
  4: 'C.CP: at the charger\u2019s power limit',
  5: 'C.TP: less power because of temperature',
  6: 'I.CV: holding the input voltage',
  7: 'I.CC: at the input current limit',
  8: 'I.CP: at the input power limit',
  9: 'O.AP: at the total output power limit',
  10: 'O.BV: channel voltages out of balance',
  11: 'O.BC: channel currents out of balance',
  12: 'O.PC: at the channel power limit',
};

/** Empty when the screen shows nothing for the number. */
export const controlText = (control: number) => CONTROL[control] ?? `control ${control}`;

// The error messages of the DX8 manual ("Error Messages", numbered 02XX to 32XX). The number is the high byte of the
// error register: 1280 = 0x0500 = 05XX, seen with no battery connected. No other one has been seen on a charger, and
// from 10XX on it is taken that the manual counts in decimal.
const ERRORS: Readonly<Record<number, string>> = {
  2: 'Input over voltage',
  3: 'Input under voltage',
  4: 'Output over voltage',
  5: 'Low battery voltage',
  6: 'High battery voltage',
  7: 'Output over current (+)',
  8: 'Output over current (-)',
  9: 'Input over current (+)',
  10: 'Input over current (-)',
  11: 'Internal temperature too high',
  12: 'Internal temperature too low',
  13: 'Connection check error',
  15: 'Battery polarity reversed',
  16: 'Internal control error',
  17: 'Safe time limit exceeded',
  18: 'Safe capacity limit exceeded',
  19: 'Safe temperature range exceeded',
  20: 'Output connection broken',
  21: 'Balance port connection error',
  22: 'Low cell voltage on the balance port',
  23: 'High cell voltage on the balance port',
  24: 'Balance port sum is lower than the output voltage',
  25: 'Balance port sum is higher than the output voltage',
  26: 'Number of cells does not match the setting',
  27: 'Number of cells setting appears low',
  28: 'Number of cells setting appears high',
  29: 'Balance not needed, remove the balance port connection',
  30: 'Balance required: the balance port is unplugged',
  31: 'Auto cell count failed: connect a balance lead or set the cells',
  32: 'AD watchdog error',
};

/** Empty when the manual does not list the number. */
export const errorText = (error: number) => ERRORS[error >> 8] ?? '';

/** As on the charger: 1:15, or 1:02:03 from an hour. */
export function timeText(seconds: number): string {
  const s = Math.floor(seconds);
  const two = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

// The run status numbers that have a name on the page.
export const isKnownStatus = (run: number) => [0, 1, 2, 5, 7, 11, 12, 13, 14, 17, 40, 41].includes(run);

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
