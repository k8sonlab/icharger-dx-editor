# Known and unknown DX8 memory settings

Status as of 2026-12-24. Setting names and ranges are from the DX8 English manual 1.0.2 (`icharger dx8 en manual.pdf`), Offsets are inside one 256-byte memory record; 16-bit values can sit at odd offsets.

Confidence: **diff** = confirmed by changing it on the charger; **default** = the byte holds exactly the manual's default in the built-in memories (strong hint, not proof); **hint** = a guess from how bytes vary.

## Mapped
See `docs/fields.csv` (generated from `src/core/fields.ts`), with the evidence for each setting.

## Not mapped yet
| Setting | Hint | Test |
|---|---|---|
| Regenerative: Channel Join | +0x99, changed together with other settings; shown read-only | change it on its own |
| Balance Only program settings | unknown | change one |
| Pb charge mode (Normal/Reflex) | NiMH keeps its own at +0x43; not checked for Pb | change it on a Pb memory |

## Not decoded at all
- Global settings block 0x200..0x2B3: temperature, fans, output power, input limits, anti-spark, USB PD, language, temperature unit, beep tones and LCD screen are mapped (see format.md). The selected input source is not: change it and save one backup.
- Header 0x00..0x4F. Byte 0x1B went from 0 to 0x0F after charger-side changes.
- The NiZn, Pb, NiMH and NiCd positions have not been checked on the Duos.

## Mapped but not confirmed on a charger
Restoring a `.bak` made by the tool was confirmed on a DX8 for cell voltages (LiPo, LiIo, LiFe, LiHV, LTO), capacity,
currents and the two discharge switches. Not confirmed by a restore: the NiZn, Pb, NiMH, NiCd and Power settings, the
charger setup, a changed battery type, and any file for a DX12, DX6 or Duo.

## Faster way to find many settings at once
Make one extra memory and give each setting a different odd value that no other setting uses, for example cycle count 7, cycle delay 11, safety timer 77, balance diff 4 mV, restore time 5 min. Save one backup. Each value then shows up as a distinct byte, so many settings are identified from one file. Safety-related ones still get a one-setting check before the tool is allowed to write them.
