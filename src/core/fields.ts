// Data-driven field table for one 256-byte DX8 memory record.
// The CLI, the CSV and the web editor are all built from this table: add an entry here and
// the setting shows up everywhere. Offsets are relative to the start of the record, little-endian.
// Order matters: the web editor shows settings in this order inside each tab and section.

export type Confidence = 'high' | 'medium' | 'low';
export type FieldKind = 'u32' | 'u16' | 'u8';
export const TABS = ['Setup', 'Power', 'Charge', 'Storage', 'Discharge', 'Cycle', 'Options'] as const;
export type Tab = (typeof TABS)[number];

export interface FieldOption {
  value: number; // in the same units as getField()
  label: string;
  unverified?: boolean; // shown when a file holds it, but never written
  alias?: string; // shorter name also accepted as input
}

export interface FieldDef {
  key: string; // CSV column name and CLI key
  tab: Tab; // where the charger shows it
  section?: string; // heading inside the tab
  label: string;
  offset: number;
  kind: FieldKind;
  bit?: number; // an on/off setting kept in one bit of a u8: only that bit is read and written
  scale: number; // value = raw * scale
  decimals: number;
  min: number; // enforced on write
  max: number;
  unit?: string;
  display?: { unit: string; factor: number; decimals: number }; // friendlier unit for the web editor
  zeroMeans?: string; // 0 is also allowed and means this (for example 'Off')
  options?: readonly FieldOption[]; // a choice instead of a free number
  activeWhen?: { key: string; value?: number; not?: number }; // the charger only uses it while another field has (or has not) this value
  // An on/off field the charger shows as one more choice in this list, not as a setting of its own.
  // Choosing it sets that field to 1 and stores `store` here, which is what the charger was seen to do.
  extraChoice?: { key: string; label: string; store: number };
  types?: readonly BatteryType[]; // battery types whose charger menus have this setting; all if not set
  typeRules?: Partial<Record<BatteryType, Partial<Pick<FieldDef, 'label' | 'min' | 'max' | 'options' | 'tab'>>>>; // what differs by type
  confidence: Confidence;
  writable: boolean; // low-confidence fields are read-only until verified on the charger
  // Where each battery type keeps its own value. `offset` is the LiPo one. Use fieldFor() to get a type's field.
  offsets?: Partial<Record<BatteryType, number>>;
  unmapped?: boolean; // set by fieldFor: this type's place in the file is not known, so it is read-only
  voltage?: VoltageUse; // which VOLTAGES table holds its range for each battery type
  notes?: string;
}

// Battery type byte at +0x3D. Confirmed: built-in slots 0..9 hold 0..9 in this order.
/** The value of `extraChoice` in a merged list. */
export const EXTRA_CHOICE = -1;

/** Whether a field is in use, given the choice its `activeWhen` field shows. */
export function isActive(def: FieldDef, parentValue: number): boolean {
  const w = def.activeWhen;
  return !w || (w.not === undefined ? parentValue === w.value : parentValue !== w.not);
}

export const BATTERY_TYPE_OFFSET = 0x3d;
export const BATTERY_TYPES = ['LiPo', 'LiIo', 'LiFe', 'LiHV', 'LTO', 'NiMH', 'NiCd', 'NiZn', 'Pb', 'Power'] as const;

export type BatteryType = (typeof BATTERY_TYPES)[number];

// Which battery types have which menus (DX8 manual 1.0.2, "Setup of Different Batteries").
// The manual also lists a "User" lithium type; it has not been seen in a backup, so it has no type number here.
const BALANCED: readonly BatteryType[] = ['LiPo', 'LiIo', 'LiFe', 'LiHV', 'LTO', 'NiZn'];
const WITH_STORAGE: readonly BatteryType[] = ['LiPo', 'LiIo', 'LiFe', 'LiHV', 'LTO'];
const CONSTANT_VOLTAGE: readonly BatteryType[] = [...BALANCED, 'Pb']; // charged to a voltage, then down to an end current
const NICKEL: readonly BatteryType[] = ['NiMH', 'NiCd'];
const POWER: readonly BatteryType[] = ['Power'];
// A supply memory has the same safety limits as a charge, on its own screen.
const IN_POWER_TAB: FieldDef['typeRules'] = { Power: { tab: 'Power' } };
const PROGRAMS: readonly BatteryType[] = BATTERY_TYPES.filter((t) => t !== 'Power'); // Power is an adjustable supply, with no battery programs

/** Charger range and default of a voltage, in mV. */
export interface VoltageRange { min: number; max: number; def: number; wholePack?: boolean }
export type VoltageUse = 'charge' | 'storage' | 'discharge';
const mV = (min: number, max: number, def: number): VoltageRange => ({ min, max, def });

// Per cell, from the DX8 manual 1.0.2. NiMH and NiCd discharge is the one exception: it is for the whole pack.
export const VOLTAGES: Record<VoltageUse, Partial<Record<BatteryType, VoltageRange>>> = {
  charge: {
    LiPo: mV(3850, 4350, 4200), LiIo: mV(3750, 4350, 4100), LiFe: mV(3300, 3800, 3600), LiHV: mV(3900, 4400, 4350),
    LTO: mV(2500, 3100, 2850), NiZn: mV(1200, 2000, 1900), Pb: mV(2000, 2600, 2400),
  },
  storage: {
    LiPo: mV(3700, 3900, 3850), LiIo: mV(3600, 3800, 3750), LiFe: mV(3100, 3400, 3300), LiHV: mV(3750, 4100, 3900),
    LTO: mV(2400, 2600, 2500),
  },
  discharge: {
    LiPo: mV(3000, 4100, 3500), LiIo: mV(2500, 4000, 3500), LiFe: mV(2000, 3500, 2500), LiHV: mV(3000, 4250, 3600),
    LTO: mV(1500, 2900, 1800), NiZn: mV(900, 1600, 1100), Pb: mV(1500, 2400, 1800),
    NiMH: { ...mV(100, 35000, 800), wholePack: true }, NiCd: { ...mV(100, 35000, 800), wholePack: true },
  },
};
const lipoRange = (use: VoltageUse) => ({ voltage: use, min: VOLTAGES[use].LiPo!.min, max: VOLTAGES[use].LiPo!.max });

const named = (labels: readonly string[]): FieldOption[] => labels.map((label, value) => ({ value, label }));
const ON_OFF = named(['Off', 'On']);
const CELL_VOLTS = { unit: 'V', factor: 0.001, decimals: 2 };
const BALANCE_START: FieldOption[] = [
  { value: 0, label: 'CV' },
  ...Array.from({ length: 10 }, (_, i) => ({ value: (i + 1) / 10, label: `CV-${((i + 1) / 10).toFixed(1)} V` })),
  { value: 1.1, label: 'Always' },
];
// In the order of the manual, which is the order of the stored values (as for every other list here).
const CYCLE_MODES: FieldOption[] = [
  { value: 0, label: 'CHG>DCHG' },
  { value: 1, label: 'DCHG>CHG' },
  { value: 2, label: 'CHG>DCHG CHG' },
  { value: 3, label: 'DCHG>CHG DCHG' },
  { value: 4, label: 'CHG>DCHG STO' },
  { value: 5, label: 'DCHG>CHG STO' },
];

// Which programs the charger's memory screen offers ("Show"). One bit each in +0x35, 1 = shown.
const shows = (key: string, label: string, bit: number, types: readonly BatteryType[]): FieldDef => ({
  key, tab: 'Setup', section: 'Shown on the charger', label,
  offset: 0x35, kind: 'u8', bit, scale: 1, decimals: 0, min: 0, max: 1, options: ON_OFF,
  types, confidence: 'high', writable: true,
  notes: `Bit ${bit}. Confirmed by switching Show off for a different program in five DX8 memories.`,
});

export const FIELDS: readonly FieldDef[] = [
  {
    key: 'battery_type', tab: 'Setup', label: 'Battery type',
    offset: 0x3d, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 9, options: named(BATTERY_TYPES),
    confidence: 'high', writable: false,
    notes: 'Not writable as a plain value: changeType() in bak.ts changes it and resets the voltages to match.',
  },
  {
    key: 'cells', tab: 'Setup', label: 'Cells',
    offset: 0x3e, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 8, options: named(['Auto', '1S', '2S', '3S', '4S', '5S', '6S', '7S', '8S']),
    types: ['LiPo', 'LiIo', 'LiFe', 'LiHV', 'LTO', 'NiZn', 'Pb'],
    // 2 V per cell. A built-in Pb memory holds 0, which the charger shows as 6S.
    typeRules: { Pb: { min: 0, max: 15, options: [{ value: 0, label: '12 V (6S, default)' }, ...Array.from({ length: 15 }, (_, n) => ({ value: n + 1, label: `${2 * (n + 1)} V (${n + 1}S)`, alias: `${n + 1}S` }))] } },
    confidence: 'high', writable: true,
    notes: 'Confirmed by diffs: 3S saved 3, 8S saved 8, Auto saved 0. Manual: Auto (default) or 1-8S. Pb: the DX8 offers 1-15S and shows a stored 0 as 6S (seen on its screen).',
  },
  {
    key: 'capacity_mAh', tab: 'Setup', label: 'Capacity',
    offset: 0x28, kind: 'u32', scale: 1, decimals: 0, min: 50, max: 999900, unit: 'mAh', zeroMeans: 'Ignore',
    types: PROGRAMS,
    confidence: 'high', writable: true,
    notes: 'Manual: Ignore (default) or 50-999900 mAh, so it needs 4 bytes.',
  },
  {
    key: 'power_voltage_mV', tab: 'Power', label: 'Output voltage',
    offset: 0xb9, kind: 'u16', scale: 1, decimals: 0, min: 2000, max: 36500, unit: 'mV', display: CELL_VOLTS,
    types: POWER,
    confidence: 'high', writable: true,
    notes: 'Manual: 2-36.5 V, default 5 V. One change on a DX8: 5 -> 36.2 V changed +0xB9.',
  },
  {
    key: 'power_current_A', tab: 'Power', label: 'Output current',
    offset: 0xbb, kind: 'u16', scale: 0.01, decimals: 2, min: 1, max: 30, unit: 'A',
    types: POWER,
    confidence: 'high', writable: true,
    notes: 'Manual: 1-30 A, default 15 A. One change on a DX8: 15 -> 2.4 A changed +0xBB (10 mA units).',
  },
  {
    key: 'power_lock', tab: 'Power', label: 'Lock',
    offset: 0xbd, kind: 'u8', bit: 0, scale: 1, decimals: 0, min: 0, max: 1, options: ON_OFF,
    types: POWER,
    confidence: 'high', writable: true,
    notes: 'Bit 0. The settings cannot be changed while the program runs. One change on a DX8.',
  },
  {
    key: 'power_auto_start', tab: 'Power', label: 'Auto start',
    offset: 0xbd, kind: 'u8', bit: 1, scale: 1, decimals: 0, min: 0, max: 1, options: ON_OFF,
    types: POWER,
    confidence: 'high', writable: true,
    notes: 'Bit 1. The program starts by itself when the charger is powered on again. Set on two DX8 memories.',
  },
  {
    key: 'power_live_update', tab: 'Power', label: 'Live update',
    offset: 0xbd, kind: 'u8', bit: 2, scale: 1, decimals: 0, min: 0, max: 1, options: ON_OFF,
    types: POWER,
    confidence: 'high', writable: true,
    notes: 'Bit 2. Changes take effect while the program runs. Set with auto start on one DX8 memory.',
  },
  {
    key: 'charge_current_A', tab: 'Charge', label: 'Charge current',
    offset: 0x62, kind: 'u16', scale: 0.01, decimals: 2, min: 0.05, max: 30, unit: 'A',
    types: PROGRAMS,
    confidence: 'high', writable: true,
    notes: 'Stored in 10 mA units. 30 A is the per-channel maximum of the DX8.',
  },
  {
    key: 'charge_mode', tab: 'Charge', label: 'Charge mode',
    offset: 0x47, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 3, options: ['Slow', 'Normal', 'Fast', 'User'].map((name, value) => ({ value, label: `${name} Balance`, alias: name })),
    extraChoice: { key: 'not_balance', label: 'Not Balance', store: 3 },
    types: BALANCED,
    confidence: 'high', writable: true,
    notes: 'Diffs: Normal 1, Slow 0, Fast 2, User 3. Not Balance leaves this byte at User and sets flag +0x41 = 1 (not exposed).',
  },
  {
    key: 'not_balance', tab: 'Charge', label: 'Balancing',
    offset: 0x41, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 1, options: named(['Balance', 'Not Balance']),
    types: BALANCED,
    confidence: 'high', writable: true,
    notes: 'Diff: User -> Not Balance changed only +0x41 0 -> 1 and left the charge mode byte alone. Also 1 in the memories named Unbal.',
  },
  {
    key: 'ni_charge_mode', tab: 'Charge', label: 'Charge mode',
    offset: 0x43, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 1, options: named(['Normal', 'Reflex']),
    types: NICKEL,
    confidence: 'high', writable: true,
    notes: 'One change on a DX8 NiMH memory: Normal -> Reflex changed +0x43 0 -> 1. NiCd has the same menu and is taken to use the same byte.',
  },
  {
    key: 'full_charge_mV', tab: 'Charge', label: 'Cell voltage',
    offset: 0x50, kind: 'u16', scale: 1, decimals: 0, ...lipoRange('charge'), unit: 'mV', display: CELL_VOLTS,
    types: CONSTANT_VOLTAGE,
    confidence: 'high', writable: true, offsets: { LiPo: 0x50, LiIo: 0x52, LiFe: 0x54, LiHV: 0xa6, LTO: 0xac, NiZn: 0xa1, Pb: 0x7a },
    notes: 'One value per battery type. LiPo confirmed by diffs; LiIo, LiFe, LiHV and LTO confirmed by restoring a file with unusual values and reading them on a DX8; NiZn and Pb by one diff each.',
  },
  {
    key: 'charge_end_pct', tab: 'Charge', label: 'End current',
    offset: 0x66, kind: 'u16', scale: 1, decimals: 0, min: 1, max: 50, unit: '%',
    types: CONSTANT_VOLTAGE,
    confidence: 'high', writable: true,
    notes: 'Manual: 1-50 %, default 10 %. Confirmed by diffs: 10, 25, 50 and 30 % were saved at +0x66 (one byte changed each time).',
  },
  {
    key: 'balance_charge_end_raw', tab: 'Charge', label: 'Stop when',
    offset: 0x2d, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 3, options: [ // the aliases are the names used up to 0.1.1
      { value: 0, label: 'End Current OFF, Detect Balance ON', alias: 'Cells balanced' },
      { value: 1, label: 'End Current ON, Detect Balance OFF', alias: 'End current reached' },
      { value: 2, label: 'End Current OR Detect Balance', alias: 'Either one (OR)' },
      { value: 3, label: 'End Current AND Detect Balance', alias: 'Both (AND)' },
    ],
    types: BALANCED,
    confidence: 'high', writable: true,
    notes: 'Menu order: 1 OFF/ON (Current off, Balance on), 2 ON/OFF (Current on, Balance off), 3 OR, 4 AND. Diffs: OFF/ON (default) 0, OR 2, AND 3; ON/OFF = 1 by elimination (the menu has only four options). Check the screen after restoring.',
  },
  {
    key: 'balance_start_V', tab: 'Charge', section: 'User balance', label: 'Start balancing at',
    offset: 0x48, kind: 'u8', scale: 0.1, decimals: 1, min: 0, max: 1.1, options: BALANCE_START, activeWhen: { key: 'charge_mode', not: EXTRA_CHOICE },
    types: BALANCED,
    confidence: 'high', writable: true,
    notes: 'Manual: used by every balance mode, not by Not Balance. Diffs: CV-0.1 V = 1, CV-0.2 V = 2, CV-0.5 V = 5, Always = 11 (0x0B), shown as 1.1. Values 0-1.1 are range-checked.',
  },
  {
    key: 'balance_diff_mV', tab: 'Charge', section: 'User balance', label: 'Balance diff',
    offset: 0x4b, kind: 'u8', scale: 1, decimals: 0, min: 1, max: 10, unit: 'mV', activeWhen: { key: 'charge_mode', value: 3 },
    types: BALANCED,
    confidence: 'high', writable: true,
    notes: 'Manual: 1-10 mV, default 5. Diff: 5 -> 3. Only used in User charge mode.',
  },
  {
    key: 'balance_set_point_mV', tab: 'Charge', section: 'User balance', label: 'Balance set point',
    offset: 0x4d, kind: 'u8', scale: 1, decimals: 0, min: 1, max: 50, unit: 'mV', activeWhen: { key: 'charge_mode', value: 3 },
    types: BALANCED,
    confidence: 'high', writable: true,
    notes: 'Manual: 1-50 mV, default 5. Diff: 5 -> 8.',
  },
  {
    key: 'balance_over_charge_mV', tab: 'Charge', section: 'User balance', label: 'Balance over charge',
    offset: 0x4c, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 50, unit: 'mV', activeWhen: { key: 'charge_mode', value: 3 },
    types: BALANCED,
    confidence: 'high', writable: true,
    notes: 'Manual: 0-50 mV, default 0. Diff: 0 -> 4. The manual warns to keep 0 unless you understand it.',
  },
  {
    key: 'balance_done_delay_min', tab: 'Charge', section: 'User balance', label: 'Balance done delay',
    offset: 0x4e, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 20, unit: 'min', activeWhen: { key: 'charge_mode', value: 3 },
    types: BALANCED,
    confidence: 'high', writable: true,
    notes: 'Manual: 0-20 min, default 1. Diff: 1 -> 7.',
  },
  {
    key: 'restore_lowest_mV', tab: 'Charge', section: 'Advanced', label: 'Restore lowest voltage',
    offset: 0x82, kind: 'u16', scale: 1, decimals: 0, min: 500, max: 2500, unit: 'mV', display: CELL_VOLTS,
    types: CONSTANT_VOLTAGE,
    confidence: 'high', writable: true,
    notes: 'Manual: 0.5-2.5 V/cell, default 1.0 V. Confirmed by a diff: 1000 -> 1500 mV.',
  },
  {
    key: 'restore_time_min', tab: 'Charge', section: 'Advanced', label: 'Restore charge time',
    offset: 0x84, kind: 'u16', scale: 1, decimals: 0, min: 1, max: 5, unit: 'min',
    types: CONSTANT_VOLTAGE,
    confidence: 'high', writable: true,
    notes: 'Manual: 1-5 min, default 3. Confirmed by two diffs: 3 -> 4 and 3 -> 2.',
  },
  {
    key: 'restore_current_A', tab: 'Charge', section: 'Advanced', label: 'Restore charge current',
    offset: 0x86, kind: 'u16', scale: 0.01, decimals: 2, min: 0.02, max: 0.5, unit: 'A',
    types: CONSTANT_VOLTAGE,
    confidence: 'high', writable: true,
    notes: 'Manual: 0.02-0.5 A, default 0.1. Confirmed by two diffs: 0.1 -> 0.25 and 0.1 -> 0.35 A (10 mA units).',
  },
  {
    key: 'keep_charging_flag', tab: 'Charge', section: 'Advanced', label: 'Keep charging after done',
    offset: 0x4f, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 1, options: ON_OFF,
    types: BALANCED,
    confidence: 'high', writable: true,
    notes: 'Diff: off -> on changed +0x4F 0 -> 1 with no other flag changing. An earlier guess put this at +0x8C.',
  },
  {
    key: 'peak_sensitivity_mV', tab: 'Charge', section: 'Advanced', label: 'Delta V sensitivity',
    offset: 0x6c, kind: 'u8', scale: 1, decimals: 0, min: 1, max: 20, unit: 'mV',
    types: NICKEL,
    confidence: 'high', writable: true,
    notes: 'Manual: 1-20 mV, default 3 (NiMH) or 5 (NiCd). Diffs: 3 -> 7 and 5 -> 13.',
  },
  {
    key: 'peak_delay_min', tab: 'Charge', section: 'Advanced', label: 'Delta V delay time',
    offset: 0x6e, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 20, unit: 'min',
    types: NICKEL,
    confidence: 'high', writable: true,
    notes: 'Manual: 0-20 min, default 3. Diffs: 3 -> 11 and 3 -> 19.',
  },
  {
    key: 'allow_0V', tab: 'Charge', section: 'Advanced', label: 'Allow 0 V charging',
    offset: 0x76, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 1, options: ON_OFF,
    types: NICKEL,
    confidence: 'high', writable: true,
    notes: 'Diff on a DX8 NiMH memory: on -> off changed +0x76 1 -> 0.',
  },
  {
    key: 'trickle', tab: 'Charge', section: 'Trickle', label: 'Trickle charge',
    offset: 0x70, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 1, options: ON_OFF,
    types: NICKEL,
    confidence: 'high', writable: true,
    notes: 'Diffs: off -> on changed +0x70 0 -> 1.',
  },
  {
    key: 'trickle_current_A', tab: 'Charge', section: 'Trickle', label: 'Trickle current',
    offset: 0x72, kind: 'u16', scale: 0.01, decimals: 2, min: 0.02, max: 1, unit: 'A', activeWhen: { key: 'trickle', value: 1 },
    types: NICKEL,
    confidence: 'high', writable: true,
    notes: 'Manual: 0.02-1 A, default 0.05. Diffs: 0.05 -> 0.13 and 0.23 A (10 mA units).',
  },
  {
    key: 'trickle_timeout_min', tab: 'Charge', section: 'Trickle', label: 'Trickle timeout',
    offset: 0x74, kind: 'u16', scale: 1, decimals: 0, min: 1, max: 999, unit: 'min', activeWhen: { key: 'trickle', value: 1 },
    types: NICKEL,
    confidence: 'high', writable: true,
    notes: 'Manual: 1-999 min, default 5. Diffs: 5 -> 17 and 29.',
  },
  {
    key: 'charge_cut_temp_C', tab: 'Charge', section: 'Safety', label: 'Cut temperature',
    offset: 0x91, kind: 'u16', scale: 0.1, decimals: 1, min: 20, max: 80, unit: '°C',
    typeRules: IN_POWER_TAB,
    confidence: 'high', writable: true,
    notes: 'Manual: 20-80 C, default 45 C. Confirmed by a diff: 45 -> 60 C stored as 600 (tenths of a degree).',
  },
  {
    key: 'charge_max_capacity_pct', tab: 'Charge', section: 'Safety', label: 'Max capacity',
    offset: 0x8f, kind: 'u16', scale: 1, decimals: 0, min: 50, max: 200, unit: '%',
    types: PROGRAMS,
    confidence: 'high', writable: true,
    notes: 'Manual: 50-200 %, default 120 %. Confirmed by a diff: 120 -> 150. Packed at an odd offset.',
  },
  {
    key: 'charge_safety_timer_min', tab: 'Charge', section: 'Safety', label: 'Safety timer',
    offset: 0x8d, kind: 'u16', scale: 1, decimals: 0, min: 1, max: 9999, unit: 'min', zeroMeans: 'Off',
    typeRules: IN_POWER_TAB,
    confidence: 'high', writable: true,
    notes: 'Manual: 1-9999 min, default off. Confirmed by a diff: off -> 60 min changed +0x8D (earlier guess +0x93 was wrong).',
  },
  {
    key: 'storage_mV', tab: 'Storage', label: 'Storage cell voltage',
    offset: 0x56, kind: 'u16', scale: 1, decimals: 0, ...lipoRange('storage'), unit: 'mV', display: CELL_VOLTS,
    types: WITH_STORAGE,
    confidence: 'high', writable: true, offsets: { LiPo: 0x56, LiIo: 0x58, LiFe: 0x5a, LiHV: 0xa8, LTO: 0xae },
    notes: 'One value per battery type. LiPo confirmed by diffs; LiIo, LiFe, LiHV and LTO confirmed by restoring a file with unusual values and reading them on a DX8.',
  },
  {
    key: 'storage_compensation_V', tab: 'Storage', label: 'Storage compensation',
    offset: 0x9f, kind: 'u8', scale: 0.001, decimals: 3, min: 0, max: 0.2, unit: 'V',
    types: WITH_STORAGE,
    confidence: 'medium', writable: true,
    notes: 'Manual: 0-0.2 V, default 0.01. Diff: 0.01 -> 0.05 changed +0x9F 10 -> 50 (mV).',
  },
  {
    key: 'accelerated_storage_flag', tab: 'Storage', label: 'Accelerated storage',
    offset: 0x9e, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 1, options: ON_OFF,
    types: WITH_STORAGE,
    confidence: 'medium', writable: true,
    notes: 'Diff: on -> off changed +0x9E 1 -> 0.',
  },
  {
    key: 'discharge_current_A', tab: 'Discharge', label: 'Discharge current',
    offset: 0x64, kind: 'u16', scale: 0.01, decimals: 2, min: 0.05, max: 30, unit: 'A',
    types: PROGRAMS,
    confidence: 'high', writable: true,
    notes: 'Stored in 10 mA units.',
  },
  {
    key: 'discharge_cutoff_mV', tab: 'Discharge', label: 'Discharge cell voltage',
    offset: 0x5c, kind: 'u16', scale: 1, decimals: 0, ...lipoRange('discharge'), unit: 'mV', display: CELL_VOLTS,
    types: PROGRAMS,
    confidence: 'high', writable: true, offsets: { LiPo: 0x5c, LiIo: 0x5e, LiFe: 0x60, LiHV: 0xaa, LTO: 0xb0, NiZn: 0xa3, Pb: 0x7c, NiMH: 0x78, NiCd: 0x78 },
    // For these two the charger takes one voltage for the whole pack, not per cell.
    typeRules: { NiMH: { label: 'Discharge pack voltage' }, NiCd: { label: 'Discharge pack voltage' } },
    notes: 'One value per battery type; NiMH and NiCd hold it for the whole pack. LiPo confirmed by diffs; LiIo, LiFe, LiHV and LTO confirmed by restoring a file with unusual values and reading them on a DX8; NiZn, Pb, NiMH and NiCd by one diff each.',
  },
  {
    key: 'discharge_end_pct', tab: 'Discharge', label: 'End current',
    offset: 0x68, kind: 'u16', scale: 1, decimals: 0, min: 1, max: 100, unit: '%',
    types: PROGRAMS,
    confidence: 'high', writable: true,
    notes: 'Manual: 1-100 %, default 50 %. Confirmed by a diff: 50 -> 30 changed +0x68.',
  },
  {
    key: 'regen_mode', tab: 'Discharge', section: 'Regenerative', label: 'Regenerative mode',
    offset: 0x6a, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 2, options: named(['Off', 'To input', 'To channel']),
    types: PROGRAMS,
    confidence: 'high', writable: true,
    notes: 'Diffs: off 0, to input 1, to channel 2.',
  },
  {
    key: 'regen_channel_join', tab: 'Discharge', section: 'Regenerative', label: 'Type of',
    offset: 0x99, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 1, options: named(['Resistance or bulbs', 'Charging battery']), activeWhen: { key: 'regen_mode', value: 2 },
    types: PROGRAMS,
    confidence: 'medium', writable: false,
    notes: 'Charger menu "Channel join". Changed 0 -> 1 when Battery was chosen, together with the limits, which the charger then greys out. Read-only until checked on its own.',
  },
  {
    key: 'regen_voltage_limit_V', tab: 'Discharge', section: 'Regenerative', label: 'Voltage limit',
    offset: 0x9a, kind: 'u16', scale: 0.001, decimals: 3, min: 2, max: 36.5, unit: 'V', display: { unit: 'V', factor: 1, decimals: 1 }, activeWhen: { key: 'regen_mode', value: 2 },
    types: PROGRAMS,
    confidence: 'high', writable: true,
    notes: 'Manual: 2-36.5 V in 0.1 V steps, default 12 V. Diff: 12 V (12000 mV) -> 36.5 V (36500).',
  },
  {
    key: 'regen_current_limit_A', tab: 'Discharge', section: 'Regenerative', label: 'Current limit',
    offset: 0x9c, kind: 'u16', scale: 0.01, decimals: 2, min: 0.05, max: 30, unit: 'A', activeWhen: { key: 'regen_mode', value: 2 },
    types: PROGRAMS,
    confidence: 'high', writable: true,
    notes: 'Manual: 0.05-30 A, default 1 A. Diff: 1 A (100) -> 30 A (3000), 10 mA units.',
  },
  {
    key: 'extra_discharge', tab: 'Discharge', section: 'Advanced', label: 'Extra discharge',
    offset: 0x42, kind: 'u8', bit: 0, scale: 1, decimals: 0, min: 0, max: 1, options: ON_OFF,
    types: BALANCED, confidence: 'high', writable: true,
    notes: 'Bit 0. Confirmed by restoring a file with each combination of the two switches and reading them on a DX8.',
  },
  {
    key: 'discharge_balance', tab: 'Discharge', section: 'Advanced', label: 'Balance while discharging',
    offset: 0x42, kind: 'u8', bit: 1, scale: 1, decimals: 0, min: 0, max: 1, options: ON_OFF,
    types: BALANCED, confidence: 'high', writable: true,
    notes: 'Bit 1. Confirmed by restoring a file with each combination of the two switches and reading them on a DX8.',
  },
  {
    key: 'discharge_cut_temp_C', tab: 'Discharge', section: 'Safety', label: 'Cut temperature',
    offset: 0x97, kind: 'u16', scale: 0.1, decimals: 1, min: 20, max: 80, unit: '°C',
    types: PROGRAMS,
    confidence: 'high', writable: true,
    notes: 'Manual: 20-80 C, default 45 C. Confirmed by a diff: 45 -> 55 C stored as 550.',
  },
  {
    key: 'discharge_max_capacity_pct', tab: 'Discharge', section: 'Safety', label: 'Max capacity',
    offset: 0x95, kind: 'u16', scale: 1, decimals: 0, min: 50, max: 200, unit: '%',
    types: PROGRAMS,
    confidence: 'high', writable: true,
    notes: 'Manual: 50-200 %, default 90 %. Confirmed by a diff: 90 -> 110.',
  },
  {
    key: 'discharge_safety_timer_min', tab: 'Discharge', section: 'Safety', label: 'Safety timer',
    offset: 0x93, kind: 'u16', scale: 1, decimals: 0, min: 1, max: 9999, unit: 'min', zeroMeans: 'Off',
    types: PROGRAMS,
    confidence: 'high', writable: true,
    notes: 'Manual: 1-9999 min, default off. Diff: off -> 77 min changed +0x93.',
  },
  {
    key: 'cycle_mode', tab: 'Cycle', label: 'Cycle mode',
    offset: 0x8c, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 5, options: CYCLE_MODES,
    // STO ends in a storage program, which these types do not have.
    typeRules: Object.fromEntries((['NiZn', 'NiMH', 'NiCd', 'Pb'] as const).map((t) => [t, { max: 3, options: CYCLE_MODES.slice(0, 4) }])),
    types: PROGRAMS,
    confidence: 'medium', writable: true,
    notes: 'Diff: CHG>DCHG -> DCHG>CHG changed +0x8C 0 -> 1. Names 2-5 follow the manual order, which the owner confirmed is the order on the charger; no diff of their own. 4 and 5 exist in user memories.',
  },
  {
    key: 'cycle_count', tab: 'Cycle', label: 'Cycle count',
    offset: 0x88, kind: 'u16', scale: 1, decimals: 0, min: 1, max: 99,
    types: PROGRAMS,
    confidence: 'high', writable: true,
    notes: 'Manual: 1-99, default 3. Confirmed by two diffs: 3 -> 7 and 3 -> 9.',
  },
  {
    key: 'cycle_delay_min', tab: 'Cycle', label: 'Delay time',
    offset: 0x8a, kind: 'u16', scale: 1, decimals: 0, min: 0, max: 9999, unit: 'min',
    types: PROGRAMS,
    confidence: 'high', writable: true,
    notes: 'Manual: 0-9999 min, default 3. Diff: 3 -> 11.',
  },
  {
    key: 'channel_mode', tab: 'Options', label: 'Channel mode',
    offset: 0x37, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 1, options: named(['Asynchronous', 'Synchronous']),
    confidence: 'high', writable: true,
    notes: 'One change on a DX8: Asynchronous -> Synchronous changed +0x37 0 -> 1.',
  },
  {
    key: 'auto_save', tab: 'Options', label: 'Auto save before the program runs',
    offset: 0x2c, kind: 'u8', scale: 1, decimals: 0, min: 0, max: 1, options: ON_OFF,
    confidence: 'high', writable: true,
    notes: 'One change on a DX8: on -> off changed +0x2C 1 -> 0.',
  },
  {
    key: 'log_to_sd', tab: 'Options', label: 'Save log to SD card',
    offset: 0x38, kind: 'u8', bit: 0, scale: 1, decimals: 0, min: 0, max: 1, options: ON_OFF,
    confidence: 'high', writable: true,
    notes: 'Bit 0. One change on a DX8: on -> off changed +0x38 1 -> 0.',
  },
  {
    key: 'log_after_done', tab: 'Options', label: 'Continue logging after completion',
    offset: 0x38, kind: 'u8', bit: 1, scale: 1, decimals: 0, min: 0, max: 1, options: ON_OFF,
    confidence: 'high', writable: true,
    notes: 'Bit 1. One change on a DX8: off -> on changed +0x38 1 -> 3.',
  },
  {
    key: 'log_interval_s', tab: 'Options', label: 'Log interval',
    offset: 0x39, kind: 'u16', scale: 0.1, decimals: 1, min: 0.5, max: 60, unit: 's',
    confidence: 'high', writable: true,
    notes: 'Manual: 0.5-60 s in 0.5 s steps. Confirmed by two diffs: 1.0 -> 1.5 and 1.0 -> 2.5 s, stored in tenths of a second.',
  },
  {
    key: 'run_counter', tab: 'Options', label: 'Run counter',
    offset: 0x3b, kind: 'u16', scale: 1, decimals: 0, min: 0, max: 999,
    confidence: 'high', writable: true,
    notes: 'Diffs: 0 -> 12 and 0 -> 111. Counter 0 -> 12 changed +0x3B from 00 to 0C. Manual range 0-999, so 2 bytes. Earlier mislabelled as cell count.',
  },
  shows('show_charge', 'Charge', 0, PROGRAMS),
  shows('show_storage', 'Storage', 1, WITH_STORAGE),
  shows('show_discharge', 'Discharge', 2, PROGRAMS),
  shows('show_cycle', 'Cycle', 3, PROGRAMS),
  shows('show_balance', 'Balance only', 4, WITH_STORAGE),
];

export const FIELD_BY_KEY: ReadonlyMap<string, FieldDef> = new Map(FIELDS.map((f) => [f.key, f]));

/** What one charger model changes about a field, for all types or for one. See chargers.ts. */
type Limits = Partial<Pick<FieldDef, 'min' | 'max' | 'options' | 'unmapped'>>;
export type ChargerFields = Readonly<Record<string, Limits & { absent?: boolean; types?: Partial<Record<BatteryType, Limits>> }>>;

/** The field as one battery type has it on one charger: its own place in the file, limits and choices. */
export function fieldFor(def: FieldDef, type: string, charger?: { fields: ChargerFields }): FieldDef {
  let own: FieldDef = { ...def, ...def.typeRules?.[type as BatteryType] };
  if (def.offsets) {
    const offset = def.offsets[type as BatteryType];
    if (offset === undefined) return { ...own, unmapped: true };
    const { min, max } = VOLTAGES[def.voltage!][type as BatteryType]!;
    own = { ...own, offset, min, max };
  }
  const model = charger?.fields[def.key];
  if (!model) return own;
  const { types, absent: _absent, ...all } = model;
  return { ...own, ...all, ...types?.[type as BatteryType] };
}

/** Whether the charger's menus for this battery type have the setting at all. */
export function appliesTo(def: FieldDef, type: string, charger?: { fields: ChargerFields }): boolean {
  if (charger?.fields[def.key]?.absent) return false; // not worked out for this model
  return !def.types || (def.types as readonly string[]).includes(type);
}

// Which types' voltages an export of an older format holds. Under the other types it holds the LiPo value,
// which must not be read back now that they have places of their own.
const EXPORTED_VOLTAGES: Record<number, readonly string[]> = { 1: ['LiPo'], 2: WITH_STORAGE };

export function staleVoltage(def: FieldDef, type: string, version: number): boolean {
  return !!def.offsets && !!EXPORTED_VOLTAGES[version] && !EXPORTED_VOLTAGES[version]!.includes(type);
}

/**
 * Whether an export holds the setting for this type on this charger. A byte the type does not use, or whose
 * place is not known, is left out: importing it into another backup could only fail or mislead.
 */
export function isExported(def: FieldDef, type: string, charger?: { fields: ChargerFields }): boolean {
  return appliesTo(def, type, charger) && !fieldFor(def, type, charger).unmapped;
}

const sameValue = (a: number, b: number) => Math.abs(a - b) < 1e-9;

export function findOption(def: FieldDef, value: number): FieldOption | undefined {
  return def.options?.find((o) => sameValue(o.value, value));
}

/** Parses user text for a field: a number, or an option name such as "fast", "always" or "off". NaN if not understood. */
export function parseFieldInput(def: FieldDef, text: string): number {
  const t = text.trim().toLowerCase();
  if (t === '') return NaN;
  const named = def.options?.find((o) => o.label.toLowerCase() === t || o.alias?.toLowerCase() === t);
  if (named) return named.value;
  if (def.zeroMeans?.toLowerCase() === t) return 0;
  return Number(/^-?\d+,\d+$/.test(t) ? t.replace(',', '.') : t); // spreadsheets in many countries write 8,9
}

/** Why `value` may not be written to this field, or null if it is fine. */
export function valueProblem(def: FieldDef, value: number): string | null {
  if (!Number.isFinite(value)) return 'value is not a number';
  if (def.zeroMeans !== undefined && value === 0) return null;
  if (value < def.min || value > def.max) return `${value} outside allowed range ${def.min}..${def.max}`;
  if (def.options) {
    const o = findOption(def, value);
    if (!o) return `${value} is not one of the known choices`;
    if (o.unverified) return `"${o.label}" is not verified yet`;
  }
  return null;
}

/** Number text in the unit people see, for example 4200 mV -> "4.20". Extra decimals are kept, never hidden. */
export function displayNumber(def: FieldDef, value: number): string {
  const d = def.display;
  if (!d) return value.toFixed(def.decimals);
  const shown = value * d.factor;
  let digits = d.decimals;
  while (digits < 6 && Math.abs(Number(shown.toFixed(digits)) - shown) > 1e-9) digits++;
  return shown.toFixed(digits);
}

/** Text for people: option names, units, "Off" and so on. */
export function formatValue(def: FieldDef, value: number): string {
  if (def.options) return findOption(def, value)?.label ?? `Unknown (${value})`;
  if (def.zeroMeans !== undefined && value === 0) return def.zeroMeans;
  const unit = def.display?.unit ?? def.unit;
  return displayNumber(def, value) + (unit ? ` ${unit}` : '');
}
