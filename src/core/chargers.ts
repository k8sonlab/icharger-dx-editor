// One profile per charger, as data: supporting another model, or a firmware that differs, should be a new
// entry here and not new code. Browser-safe, no Node-only APIs.

import { DX12_SYSTEM, DX6_SYSTEM, DX8_SYSTEM, type SystemField } from './system.ts';
import { BATTERY_TYPES, FIELD_BY_KEY, type BatteryType, type ChargerFields, type FieldOption } from './fields.ts';

export interface Charger {
  id: string; // as written in exports
  name: string; // as shown to people
  // How a backup is recognised. `build` narrows a profile to one firmware, so list it before the general one.
  match: { model?: string; build?: string; header?: readonly number[] };
  builds?: readonly string[]; // firmware builds this profile may write to; any other opens view only
  types: readonly BatteryType[]; // battery type byte -> type
  viewOnly: boolean; // recognised, but nothing is written
  retype?: readonly BatteryType[]; // types a memory can be changed between; absent where that is not supported
  untried?: boolean; // editable, but no edited file has been restored on this charger yet: say so
  system?: readonly SystemField[]; // charger-wide settings; absent where their place is not known
  // Over USB: the device ID in register 0, and the firmware (1109 = 1.19) that writing was tried with on a real
  // charger; any other is view only. Absent until a real one was read.
  // `stop` and `start` are the same for stopping and starting a channel. `startBy` says what the number of a memory
  // means in a start: its slot or its place in the list. While that is not known, only a memory where both are the same is started.
  // `readRunning`: the firmware that memories are read with while a channel runs. Tried on the DX8; the DX12 took it over from there.
  usb?: { id: number; write: readonly number[]; stop: readonly number[]; start: readonly number[]; startBy?: 'slot' | 'position'; readRunning?: readonly number[] } | undefined;
  fields: ChargerFields; // limits and choices that differ from the table in fields.ts
}

export const DX8: Charger = {
  id: 'DX8', name: 'DX8',
  // The first 6 header bytes (one DX8, firmware 1.19; 0x02 reads as the version, as on the Duos). The bytes
  // after them changed after a configuration was loaded on the charger, so they are not compared.
  match: { header: [0xe6, 0x75, 0x55, 0x04, 0xe8, 0x03] },
  types: BATTERY_TYPES,
  viewOnly: false,
  system: DX8_SYSTEM,
  // Not Power: its memories hold settings this tool does not know.
  retype: BATTERY_TYPES.filter((t) => t !== 'Power'),
  usb: { id: 0xa6, write: [1109], stop: [1109], start: [1109], startBy: 'slot', readRunning: [1109] },
  fields: {}, // fields.ts is written from the DX8 manual
};

/** Auto, then 1S up to the most cells the model takes. */
function cells(most: number): { max: number; options: FieldOption[] } {
  return { max: most, options: Array.from({ length: most + 1 }, (_, n) => ({ value: n, label: n ? `${n}S` : 'Auto' })) };
}

// The DX12 writes its backups as the DX8 does: in one backup (firmware 1.19) the built-in memories are byte for
// byte the DX8's defaults. Limits from the DX12 manual V1.0.3 where they differ from the DX8 table. Currents
// stay at 30 A: the manual's 50 A is for synchronous mode only, which a limit per setting cannot say.
const DX12_PB_CELLS: FieldOption[] = [
  FIELD_BY_KEY.get('cells')!.typeRules!.Pb!.options![0]!,
  ...Array.from({ length: 20 }, (_, n) => ({ value: n + 1, label: `${2 * (n + 1)} V (${n + 1}S)`, alias: `${n + 1}S` })),
];
export const DX12: Charger = {
  ...DX8,
  id: 'DX12', name: 'DX12',
  match: { header: [0x0e, 0x76, 0x55, 0x04, 0xe8, 0x03] },
  system: DX12_SYSTEM,
  usb: { id: 0xa7, write: [1109], stop: [1109], start: [1109], startBy: 'slot', readRunning: [1109] },
  fields: {
    cells: { ...cells(12), types: { Pb: { min: 0, max: 20, options: DX12_PB_CELLS } } },
    full_charge_mV: { types: { LiHV: { max: 4450 } } },
    discharge_cutoff_mV: { types: { NiMH: { max: 50000 }, NiCd: { max: 50000 } } },
    power_voltage_mV: { max: 50000 },
    log_interval_s: { min: 0.2 },
  },
};

// No DX6 backup has been seen. The owner asked for the layout to be assumed from the DX8 and DX12, and the header
// is worked out from theirs: the first two bytes read 30182 on the DX8 and 30222 on the DX12, ten for each cell
// (the Duos step the same way), which makes the DX6 30162. A wrong guess leaves a DX6 file view only. Limits from
// the DX6 manual V1.0.2; where it says both 12S and 15S for Pb, the lower.
export const DX6: Charger = {
  ...DX8,
  id: 'DX6', name: 'DX6',
  match: { header: [0xd2, 0x75, 0x55, 0x04, 0xe8, 0x03] },
  untried: true,
  system: DX6_SYSTEM,
  usb: undefined, // not the DX8's: its device ID is not known
  fields: {
    cells: { ...cells(6), types: { Pb: { min: 0, max: 12, options: DX12_PB_CELLS.slice(0, 13) } } },
    charge_current_A: { max: 32 },
    discharge_current_A: { max: 32 },
    regen_current_limit_A: { max: 32 },
    regen_voltage_limit_V: { max: 28 },
    power_voltage_mV: { max: 28000 },
    power_current_A: { max: 32 },
  },
};

// Limits from the makers' manuals: 406DUO V1.2.0 and 4010DUO V2.5. Where a manual has less than a backup of the
// same model (LiHV, more cycle modes), the firmware is newer than the manual and the DX8 table stands.
const DUO_FIELDS: ChargerFields = {
  // Where the Duos keep "Show" and the two discharge switches has not been checked.
  extra_discharge: { absent: true }, discharge_balance: { absent: true },
  // Nor the memory options found on the DX8.
  channel_mode: { absent: true }, auto_save: { absent: true }, log_to_sd: { absent: true }, log_after_done: { absent: true },
  show_charge: { absent: true }, show_storage: { absent: true }, show_discharge: { absent: true },
  show_cycle: { absent: true }, show_balance: { absent: true },
  // Nor the NiMH and NiCd charge options.
  ni_charge_mode: { absent: true }, peak_sensitivity_mV: { absent: true }, peak_delay_min: { absent: true },
  allow_0V: { absent: true }, trickle: { absent: true }, trickle_current_A: { absent: true }, trickle_timeout_min: { absent: true },
  // Nor, on a Duo, where these types keep their voltages.
  full_charge_mV: { types: { NiZn: { unmapped: true }, Pb: { unmapped: true } } },
  discharge_cutoff_mV: { types: { NiZn: { unmapped: true }, Pb: { unmapped: true }, NiMH: { unmapped: true }, NiCd: { unmapped: true } } },
  charge_current_A: { max: 40 },
  discharge_current_A: { max: 40 },
  regen_voltage_limit_V: { min: 0.1, max: 40 },
  regen_current_limit_A: { max: 40 },
};

// The Duo models have no LTO and number the types differently. Worked out from the names of the built-in
// memories in one backup of each.
const DUO = {
  types: ['LiPo', 'LiIo', 'LiFe', 'NiMH', 'NiCd', 'Pb', 'NiZn', 'LiHV'] as const,
  viewOnly: false,
  untried: true,
};

export const CHARGERS: readonly Charger[] = [
  DX8,
  DX12,
  DX6,
  {
    id: '406DUO', name: '406 Duo', match: { model: '406DUO' }, ...DUO,
    // One entry per accepted firmware, as written at 0x0E1A in its backups: 2.18, then 2.19.
    builds: ['Dec 12 2016 11:51:14', 'Jul  9 2020 16:43:26'],
    fields: { ...DUO_FIELDS, cells: { ...cells(6), types: { Pb: { min: 0, ...cells(12) } } } },
  },
  {
    id: '4010DUO', name: '4010 Duo', match: { model: '4010DUO' }, ...DUO,
    builds: ['Jul  9 2020 16:14:34'], // 2.19
    fields: {
      ...DUO_FIELDS,
      // The manual's feature list says 10S for lithium, its setup page 8S.
      cells: { ...cells(10), types: { NiZn: cells(8), Pb: { min: 0, ...cells(15) } } },
      charge_current_A: { max: 40, types: { NiZn: { max: 30 } } },
      discharge_current_A: { max: 40, types: { NiZn: { max: 30 } } },
      balance_over_charge_mV: { max: 10 },
    },
  },
];

function textAt(bytes: Uint8Array, at: number, length: number): string {
  let s = '';
  for (let i = at; i < at + length && bytes[i] && bytes[i]! < 0x7f; i++) s += String.fromCharCode(bytes[i]!);
  return s;
}

/**
 * The profile naming the model (and firmware) in the file, or else the one whose header it carries. Anything
 * else is read with the DX8 layout.
 */
export function detectCharger(bytes: Uint8Array): Charger {
  const model = textAt(bytes, 0x0e0a, 16); // the Duo models write their name here
  const build = textAt(bytes, 0x0e1a, 24); // and here what looks like the firmware's build date
  const found = CHARGERS.find((c) => c.match.model === model && (!c.match.build || c.match.build === build));
  if (!found) return CHARGERS.find((c) => headerMatches(c, bytes)) ?? DX8;
  return found.builds && !found.builds.includes(build) ? { ...found, viewOnly: true } : found;
}

/** False when the file does not carry the header this profile was verified with. */
export function headerMatches(charger: Charger, bytes: Uint8Array): boolean {
  return !!charger.match.header?.every((v, i) => bytes[i] === v);
}
