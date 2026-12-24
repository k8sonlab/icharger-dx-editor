// Whether a memory may be started on a channel over USB, and what to show before it is. Browser-safe, no Node-only APIs.

import { batteryType, formatChoice, getField, type Bak } from './bak.ts';
import { FIELD_BY_KEY, VOLTAGES, appliesTo, fieldFor, type BatteryType, type FieldDef } from './fields.ts';
import { errorText, hasFailed } from './live.ts';
import { cautions } from './review.ts';
import type { ChannelStatus } from './usb.ts';

export type Program = 'charge' | 'storage' | 'discharge';
/** The number the charger has for each program. 3 is cycle and 4 balance, which are not started from here. */
export const PROGRAM_NUMBER: Readonly<Record<Program, number>> = { charge: 0, storage: 1, discharge: 2 };
export const PROGRAM_NAME: Readonly<Record<Program, string>> = { charge: 'Charge', storage: 'Storage', discharge: 'Discharge' };

/** What must not be passed while it runs. A direction that the program does not use is 0. */
export interface Limits { chargeA: number; dischargeA: number; maxV: number }

export interface StartPlan {
  rows: [label: string, value: string][];
  problems: string[]; // any of these: it may not be started
  notes: string[];
  cells: number; // as in the memory, or counted from the balance lead when the memory says Auto; 0: not known
  counted: boolean; // from the balance lead
  limits: Limits;
}

const LEAD_SLACK_V = 0.3; // between the cells together and the channel; a cell that is not read is off by far more
const LITHIUM: readonly string[] = ['LiPo', 'LiIo', 'LiFe', 'LiHV', 'LTO'];
/** Only these can be checked against the measured voltage. */
export const canBeStarted = (bak: Bak, slot: number) => LITHIUM.includes(batteryType(bak, slot));

export function planStart(bak: Bak, slot: number, program: Program, now: ChannelStatus): StartPlan {
  const type = batteryType(bak, slot);
  if (!canBeStarted(bak, slot)) return { rows: [], problems: [`A ${type} memory can only be started on the charger`], notes: [], cells: 0, counted: false, limits: { chargeA: 0, dischargeA: 0, maxV: 0 } };
  const field = (key: string): FieldDef => fieldFor(FIELD_BY_KEY.get(key)!, type, bak.charger);
  const value = (key: string) => (appliesTo(FIELD_BY_KEY.get(key)!, type, bak.charger) ? getField(bak, slot, FIELD_BY_KEY.get(key)!) : 0);
  const text = (key: string) => formatChoice(bak, slot, FIELD_BY_KEY.get(key)!);
  const volts = (mV: number) => `${(mV / 1000).toFixed(2)} V`;

  const lithium = type as BatteryType;
  const charge = VOLTAGES.charge[lithium]!, storage = VOLTAGES.storage[lithium]!, discharge = VOLTAGES.discharge[lithium]!;
  // With Auto the balance lead tells the number of cells, but only if its cells make up the voltage on the channel.
  const set = value('cells');
  const lead = now.cellsMV;
  const total = lead.reduce((a, b) => a + b, 0) / 1000;
  const counted = !set && lead.length > 0 && Math.abs(total - now.outputV) <= LEAD_SLACK_V;
  const cells = set || (counted ? lead.length : 0);
  const cell = cells ? (now.outputV * 1000) / cells : 0; // mV
  const charges = program !== 'discharge', discharges = program !== 'charge';
  const problems: string[] = [];
  const notes: string[] = [];
  const within = (key: string, range: { min: number; max: number }) => {
    const v = value(key);
    if (v < range.min || v > range.max) problems.push(`${field(key).label} is ${volts(v)}, outside ${volts(range.min)} to ${volts(range.max)} for ${type}`);
  };

  const rows: StartPlan['rows'] = [['Program', PROGRAM_NAME[program]], ['Battery type', type], ['Cells', counted ? `${cells}S, counted from the balance lead` : text('cells')], ['Capacity', text('capacity_mAh')]];
  if (charges) rows.push(['Charge current', `up to ${text('charge_current_A')}`]);
  if (discharges) rows.push(['Discharge current', `up to ${text('discharge_current_A')}`]);
  if (program === 'charge') { rows.push(['Charge to', `${volts(value('full_charge_mV'))} per cell`]); within('full_charge_mV', charge); }
  if (program === 'storage') { rows.push(['Bring to', `${volts(value('storage_mV'))} per cell`]); within('storage_mV', storage); }
  if (program === 'discharge') { rows.push(['Discharge to', `${volts(value('discharge_cutoff_mV'))} per cell`]); within('discharge_cutoff_mV', discharge); }
  rows.push(['Measured now', `${now.outputV.toFixed(2)} V${cells > 1 ? `, ${volts(cell)} per cell` : ''}`]);

  if (now.outputV < 0.5) problems.push('No battery voltage is measured on this channel');
  else if (!cells && !lead.length) problems.push('Cells is set to Auto and no balance lead is read on this channel. Connect one, or set the number of cells in the memory');
  else if (!cells) problems.push(`Cells is set to Auto and the balance lead does not add up: it shows ${lead.length} cell${lead.length > 1 ? 's' : ''} with ${total.toFixed(2)} V together, but the channel measures ${now.outputV.toFixed(2)} V`);
  else if (cell > charge.max + 50 || cell < discharge.min) problems.push(`${now.outputV.toFixed(2)} V does not fit a ${type} battery with ${cells} cell${cells > 1 ? 's' : ''}`);
  // The average can hide a cell that is far off.
  if (counted) lead.forEach((mV, i) => { if (mV > charge.max + 50 || mV < discharge.min) problems.push(`Cell ${i + 1} reads ${volts(mV)}, which does not fit a ${type} battery`); });
  if (cells > 1 && now.cellsMV.length > 0 && now.cellsMV.length !== cells) problems.push(`The balance lead shows ${now.cellsMV.length} cells, but the memory is for ${cells}`);
  if (cells > 1 && now.cellsMV.length === 0) notes.push('No balance lead is connected, so the number of cells cannot be checked.');
  if (value('channel_mode') !== 0) problems.push('This memory uses both channels together (synchronous). Start it on the charger');
  if (charges && value('charge_current_A') <= 0) problems.push('The charge current is 0');
  if (discharges && value('discharge_current_A') <= 0) problems.push('The discharge current is 0');
  if (discharges && value('regen_mode') === 2) problems.push('Discharging into the other channel can only be started on the charger');
  if (discharges && value('regen_mode') === 1) notes.push('The energy goes back to the input. Your power supply or input battery must be able to take it.');
  if (cell && program === 'discharge' && cell <= value('discharge_cutoff_mV')) problems.push('The battery is already at or below the voltage to discharge to');
  if (cell && program === 'storage') notes.push(cell > value('storage_mV') ? 'The battery is above this voltage, so it will be discharged.' : 'The battery is below this voltage, so it will be charged.');
  if (program === 'charge') notes.push(...cautions(bak, slot));
  if (discharges && value('discharge_current_A') * 1000 > value('capacity_mAh') * 3 && value('capacity_mAh') > 0) notes.push(`Discharge current is above 3C for a ${value('capacity_mAh')} mAh battery.`);

  return {
    rows, problems, notes, cells, counted,
    limits: { chargeA: charges ? value('charge_current_A') : 0, dischargeA: discharges ? value('discharge_current_A') : 0, maxV: (cells * (charge.max + 50)) / 1000 },
  };
}

const NO_BATTERY = 1280; // seen on a DX12 started without one

/** What is wrong with a running channel, if anything. */
export function beyond(limits: Limits, c: ChannelStatus): string | null {
  const slack = (a: number) => a * 1.05 + 0.1;
  if (c.currentA > slack(limits.chargeA)) return limits.chargeA ? `the charge current is ${c.currentA.toFixed(2)} A` : 'it charges instead of discharging';
  if (-c.currentA > slack(limits.dischargeA)) return limits.dischargeA ? `the discharge current is ${(-c.currentA).toFixed(2)} A` : 'it discharges instead of charging';
  if (c.outputV > limits.maxV) return `the voltage is ${c.outputV.toFixed(2)} V`;
  return hasFailed(c) ? `the charger reports error ${c.error}${errorText(c.error) ? ` (${errorText(c.error)})` : ''}${c.error === NO_BATTERY ? ', as it does when no battery is connected' : ''}` : null;
}
