// Which charger a backup is from, and what differs between them. Browser-safe, no Node-only APIs.

import { BATTERY_TYPES, type BatteryType } from './fields.ts';

export interface Charger {
  id: string; // as written in exports
  name: string; // as shown to people
  types: readonly BatteryType[]; // battery type byte -> type
  viewOnly: boolean; // recognised, but nothing is written until a restore has been tried on the charger
}

export const DX8: Charger = { id: 'DX8', name: 'DX8', types: BATTERY_TYPES, viewOnly: false };

// The Duo models have no LTO and number the types differently. Worked out from the names of the built-in
// memories in one backup of each.
const DUO_TYPES: readonly BatteryType[] = ['LiPo', 'LiIo', 'LiFe', 'NiMH', 'NiCd', 'Pb', 'NiZn', 'LiHV'];
const DUOS: readonly Charger[] = [
  { id: '406DUO', name: '406 Duo', types: DUO_TYPES, viewOnly: true },
  { id: '4010DUO', name: '4010 Duo', types: DUO_TYPES, viewOnly: true },
];

/** The Duo models write their name here as null-terminated text. */
const MODEL_OFFSET = 0x0e0a;

/** A Duo if the file names one; everything else is read with the DX8 layout (see isKnownCharger). */
export function detectCharger(bytes: Uint8Array): Charger {
  let name = '';
  for (let i = MODEL_OFFSET; i < MODEL_OFFSET + 16 && bytes[i]; i++) name += String.fromCharCode(bytes[i]!);
  return DUOS.find((c) => c.id === name) ?? DX8;
}
