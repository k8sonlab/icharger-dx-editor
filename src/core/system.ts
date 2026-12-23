// Charger-wide settings (the System Menu), stored once per file in the block at 0x200.
// Data-driven like fields.ts, but offsets are from the start of the file. Browser-safe.

export interface SystemField {
  key: string;
  section: string; // the charger screen it is on
  label: string;
  offset: number;
  kind: 'u16' | 'u32';
  scale: number; // value = raw * scale
  decimals: number;
  min: number; // enforced on write
  max: number;
  unit?: string;
  zeroMeans?: string; // 0 is also allowed and means this
  options?: readonly { value: number; label: string }[];
  slider?: boolean; // a small range, set by dragging
  writable: boolean; // false while the position rests on a value that many bytes could hold
}

type Extra = Partial<Pick<SystemField, 'unit' | 'zeroMeans' | 'options' | 'writable' | 'slider' | 'kind' | 'scale' | 'decimals'>>;
const f = (section: string, key: string, label: string, offset: number, min: number, max: number, extra: Extra = {}): SystemField =>
  ({ key, section, label, offset, min, max, kind: 'u16', scale: 1, decimals: 0, writable: true, ...extra });

const ON_OFF = [{ value: 0, label: 'Off' }, { value: 1, label: 'On' }];
const tenths = { scale: 0.1, decimals: 1 };
const celsius = { unit: '°C' }; // as stored, whichever unit the charger shows

/** A tone: its switch and its volume. The owner gave the volume's limits, 1 to 10. */
function beep(key: string, label: string, on: number, volume: number): SystemField[] {
  return [
    f('Beep tone', `${key}_tone`, label, on, 0, 1, { options: ON_OFF }),
    f('Beep tone', `${key}_tone_volume`, `${label} volume`, volume, 1, 10, { slider: true }),
  ];
}

/** One of the four input sources: 18 bytes each. */
function inputSource(n: number): SystemField[] {
  const at = 0x230 + (n - 1) * 18;
  const s = `Input limit, source ${n}`;
  const k = `input${n}_`;
  return [
    f(s, `${k}low_voltage_V`, 'Low voltage limit', at, 9, 48, { ...tenths, unit: 'V' }),
    f(s, `${k}current_A`, 'Current limit', at + 2, 1, 65, { ...tenths, unit: 'A' }),
    f(s, `${k}charge_power_W`, 'Charge power limit', at + 4, 5, 1600, { unit: 'W' }),
    f(s, `${k}regen`, 'Regenerative', at + 6, 0, 1, { options: ON_OFF }),
    f(s, `${k}regen_voltage_V`, 'Regen. voltage limit', at + 8, 9, 48, { ...tenths, unit: 'V' }),
    f(s, `${k}regen_current_A`, 'Regen. current limit', at + 10, 1, 65, { ...tenths, unit: 'A' }),
    f(s, `${k}regen_power_W`, 'Regen. power limit', at + 12, 5, 1600, { unit: 'W' }),
    f(s, `${k}regen_capacity_mAh`, 'Regen. capacity limit', at + 14, 100, 999900, { kind: 'u32', unit: 'mAh', zeroMeans: 'Ignore' }),
  ];
}

// Ranges from the DX8 manual 1.0.2. Positions worked out from one DX8 (firmware 1.19); its owner found the
// values read this way on the Temp. & Fans, Output Power and Input Limit screens (2026-12-23). Anti-sparking,
// USB PD, language, temperature unit, beep tones and LCD screen: backups changing those settings.
export const DX8_SYSTEM: readonly SystemField[] = [
  // The temperatures stay in Celsius in the file when the charger is set to Fahrenheit.
  f('Temp. & fans', 'temp_unit', 'Temperature unit', 0x200, 0, 1, { options: [{ value: 0, label: 'Celsius' }, { value: 1, label: 'Fahrenheit' }] }),
  f('Temp. & fans', 'temp_shut_down_C', 'Shut down temperature', 0x202, 65, 80, { ...tenths, ...celsius }),
  f('Temp. & fans', 'temp_power_reduce_C', 'Power reduce', 0x206, -20, -5, { ...celsius, scale: -0.1, decimals: 1 }),
  f('Temp. & fans', 'fan_on_temp_C', 'Fan on temperature', 0x204, 30, 50, { ...tenths, ...celsius }),
  f('Temp. & fans', 'fan_off_delay_min', 'Fan off delay', 0x20a, 0, 10, { unit: 'min' }),
  ...beep('key', 'Key tone', 0x218, 0x220),
  ...beep('hint', 'Hint tone', 0x21a, 0x222),
  ...beep('alarm', 'Alarm tone', 0x21c, 0x224),
  ...beep('done', 'Done beeps', 0x21e, 0x226),
  f('Beep tone', 'done_beep_length', 'Done beep length', 0x216, 0, 3, { options: ['5 times', '30 seconds', '3 minutes', 'Always'].map((label, value) => ({ value, label })) }),
  // Half the bar is the default of 16. The owner gave contrast's top, 32; brightness is taken to share it.
  f('LCD screen', 'lcd_brightness', 'Brightness', 0x20e, 0, 32, { slider: true }),
  f('LCD screen', 'lcd_contrast', 'Contrast', 0x20c, 0, 32, { slider: true }),
  f('Output power', 'ch1_charge_power_W', 'CH-1 charge power limit', 0x278, 5, 1100, { unit: 'W' }),
  f('Output power', 'ch1_discharge_power_W', 'CH-1 discharge power limit', 0x27c, 5, 45, { unit: 'W' }),
  f('Output power', 'ch2_charge_power_W', 'CH-2 charge power limit', 0x27a, 5, 1100, { unit: 'W' }),
  f('Output power', 'ch2_discharge_power_W', 'CH-2 discharge power limit', 0x27e, 5, 45, { unit: 'W' }),
  // 1 = CH-1 was seen in a backup. 2 = CH-2 is the owner's call, from the charger's list order; no file has shown it.
  f('Output power', 'partiality', 'Channel partiality', 0x280, 0, 2, { options: [{ value: 0, label: 'Same' }, { value: 1, label: 'CH-1' }, { value: 2, label: 'CH-2' }] }),
  f('Output power', 'anti_spark', 'Anti-sparking of output port', 0x294, 0, 1, { options: ON_OFF }),
  ...[1, 2, 3, 4].flatMap(inputSource),
  f('USB PD', 'usb_pd', 'USB PD', 0x208, 0, 1, { options: ON_OFF }),
  // 1 = German was seen. The Chinese numbers only follow the charger's list order, so they are shown, not written.
  f('Language', 'language', 'Language', 0x228, 0, 1, { options: ['English', 'German', 'Chinese 1', 'Chinese 2'].map((label, value) => ({ value, label })) }),
];

// The DX12 keeps the same settings in the same places; its ranges differ where the DX12 manual (V1.0.3) does:
// input low voltage limit 11 to 48 V, regeneration voltage 12 to 48 V, input power up to 1700 W, and 1200 W
// charge and 50 W discharge per channel. One backup holds these top powers as its settings, which is what
// supports the positions.
/** The DX8 table with one model's input voltage, input power and output power ranges. */
function dxSystem(volts: [number, number], regenVolts: [number, number], inputW: number, chargeW: number, dischargeW: number): readonly SystemField[] {
  const ranges: Record<string, [number, number]> = Object.fromEntries([
    ...[1, 2, 3, 4].flatMap((n): [string, [number, number]][] => [
      [`input${n}_low_voltage_V`, volts], [`input${n}_regen_voltage_V`, regenVolts],
      [`input${n}_charge_power_W`, [5, inputW]], [`input${n}_regen_power_W`, [5, inputW]],
    ]),
    ...[1, 2].flatMap((n): [string, [number, number]][] => [
      [`ch${n}_charge_power_W`, [5, chargeW]], [`ch${n}_discharge_power_W`, [5, dischargeW]],
    ]),
  ]);
  return DX8_SYSTEM.map((d) => {
    const range = ranges[d.key];
    return range ? { ...d, min: range[0], max: range[1] } : d;
  });
}

export const DX12_SYSTEM = dxSystem([11, 48], [12, 48], 1700, 1200, 50);
// DX6 manual V1.0.2. No DX6 file has been seen, so the positions are assumed to be the DX8's.
export const DX6_SYSTEM = dxSystem([9, 33], [9, 33], 1500, 900, 40);

export const systemSize = (def: SystemField): number => (def.kind === 'u32' ? 4 : 2);

export function getSystem(bytes: Uint8Array, def: SystemField): number {
  let raw = 0;
  for (let i = systemSize(def) - 1; i >= 0; i--) raw = raw * 256 + bytes[def.offset + i]!;
  return Math.round(raw * def.scale * 1e6) / 1e6;
}

export function systemProblem(def: SystemField, value: number): string | null {
  if (!Number.isFinite(value)) return 'not a number';
  if (value === 0 && def.zeroMeans) return null;
  if (def.options && !def.options.some((o) => o.value === value)) return 'not one of the choices';
  if (value < def.min || value > def.max) return `must be between ${def.min} and ${def.max}`;
  return null;
}

export function formatSystem(def: SystemField, value: number): string {
  const option = def.options?.find((o) => o.value === value);
  if (option) return option.label;
  if (value === 0 && def.zeroMeans) return def.zeroMeans;
  return `${value.toFixed(def.decimals)}${def.unit ? ` ${def.unit}` : ''}`;
}
