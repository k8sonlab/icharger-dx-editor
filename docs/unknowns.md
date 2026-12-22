# Known and unknown DX8 memory settings

Status as of 2026-12-22. Setting names and ranges are from the DX8 English manual 1.0.2 (`icharger dx8 en manual.pdf`), LiPo/LiIo/LiFe/LiHV/LTO/User memories. Offsets are inside one 256-byte memory record; 16-bit values can sit at odd offsets.

Confidence: **diff** = confirmed by changing it on the charger; **default** = the byte holds exactly the manual's default in the built-in memories (strong hint, not proof); **hint** = a guess from how bytes vary.

## Mapped
See `docs/fields.csv` (generated from `src/core/fields.ts`), with the evidence for each setting.

## Not mapped yet
| Setting | Hint | Test |
|---|---|---|
| Discharge: Balance Enable, Extra Discharge Enable | both in +0x42 from one combined diff: probably bit 1 and bit 0 | toggle each on its own |
| Regenerative: Channel Join | +0x99, changed together with other settings; shown read-only | change it on its own |
| Cycle Mode, options 3-6 | +0x8C holds 4 and 5 in user memories; names assumed from the manual's order | read the mode on the charger for such a memory |
| Channel Mode, auto save, log save to SD, show tick | unknown | toggle each |
| Balance Only program settings | unknown | change one |
| Cell voltages for LiIo, LiFe, LiHV, LTO, NiZn | other slots of the tables at +0x50, +0x56 and +0x5C, order not proven | change one per type |

## Not decoded at all
- Global settings block 0x200..0x2B3 (180 bytes). Probably the charger-wide menu (input limits, buzzer, language, calibration).
- Header 0x00..0x4F. Byte 0x1B went from 0 to 0x0F after charger-side changes.
- Other battery types (NiMH/NiCd, NiZn, Pb, Power) use different menus (reflex charge, sensitivity, trickle, ...). Only the shared fields are mapped.
- Voltage tables for LiIo, LiFe, LiHV, LTO inside each record are read but not exposed.

## Faster way to find many settings at once
Make one extra memory and give each setting a different odd value that no other setting uses, for example cycle count 7, cycle delay 11, safety timer 77, balance diff 4 mV, restore time 5 min. Save one backup. Each value then shows up as a distinct byte, so many settings are identified from one file. Safety-related ones still get a one-setting check before the tool is allowed to write them.
