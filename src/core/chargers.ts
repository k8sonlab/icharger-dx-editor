// One profile per charger, as data: supporting another model, or a firmware that differs, should be a new
// entry here and not new code. Browser-safe, no Node-only APIs.

import { BATTERY_TYPES, type BatteryType, type ChargerFields } from './fields.ts';

export interface Charger {
  id: string; // as written in exports
  name: string; // as shown to people
  // How a backup is recognised. `build` narrows a profile to one firmware, so list it before the general one.
  match: { model?: string; build?: string; header?: readonly number[] };
  types: readonly BatteryType[]; // battery type byte -> type
  viewOnly: boolean; // recognised, but nothing is written until a restore has been tried on the charger
  fields: ChargerFields; // limits and choices that differ from the table in fields.ts
}

export const DX8: Charger = {
  id: 'DX8', name: 'DX8',
  // First 16 header bytes, identical in every backup seen so far (one DX8). It is not known which of them
  // identify the model and which the firmware, so a mismatch means "do not edit".
  match: { header: [0xe6, 0x75, 0x55, 0x04, 0xe8, 0x03, 0, 0, 0x83, 0x04, 0, 0, 0x84, 0x04, 0, 0] },
  types: BATTERY_TYPES,
  viewOnly: false,
  fields: {}, // fields.ts is written from the DX8 manual
};

// The Duo models have no LTO and number the types differently. Worked out from the names of the built-in
// memories in one backup of each.
const DUO = {
  types: ['LiPo', 'LiIo', 'LiFe', 'NiMH', 'NiCd', 'Pb', 'NiZn', 'LiHV'] as const,
  viewOnly: true,
  fields: {},
};

export const CHARGERS: readonly Charger[] = [
  DX8,
  { id: '406DUO', name: '406 Duo', match: { model: '406DUO' }, ...DUO },
  { id: '4010DUO', name: '4010 Duo', match: { model: '4010DUO' }, ...DUO },
];

function textAt(bytes: Uint8Array, at: number, length: number): string {
  let s = '';
  for (let i = at; i < at + length && bytes[i] && bytes[i]! < 0x7f; i++) s += String.fromCharCode(bytes[i]!);
  return s;
}

/** The profile naming the model (and firmware) in the file; everything else is read with the DX8 layout. */
export function detectCharger(bytes: Uint8Array): Charger {
  const model = textAt(bytes, 0x0e0a, 16); // the Duo models write their name here
  const build = textAt(bytes, 0x0e1a, 24); // and here what looks like the firmware's build date
  return CHARGERS.find((c) => c.match.model === model && (!c.match.build || c.match.build === build)) ?? DX8;
}

/** False when the file does not carry the header this profile was verified with. */
export function headerMatches(charger: Charger, bytes: Uint8Array): boolean {
  return !!charger.match.header?.every((v, i) => bytes[i] === v);
}
