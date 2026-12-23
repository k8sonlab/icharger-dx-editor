# DX8 .bak format (reverse-engineered)

All findings come from one DX8 on firmware 1.19. Other firmware versions have not been checked.

Creating a memory on the charger (seen once, a copy of the built-in LiPo): the record is written after the last
one, the count at 0x0A00 goes up by one, the new slot is listed right after its source, the marker is `AA 55`
and the name is written in full. Header bytes 0x1B-0x1D also changed; their meaning is unknown and the tool
leaves them alone. After a deletion the old record can stay in the file, and its slot is missing from the order table, so the slots can have gaps.

Status: partial. Derived from one 23,040-byte backup (checked against the owner's DX8_SAVE1.bak on 2026-11-08: 14 records, byte-identical CSV round trip). Little-endian. Erased flash reads 0xFF.
Verify against your charger firmware (manual mentions v1.17); the layout may change between versions.

## DX12
From one backup (firmware 1.19, 2026-12-23). Size, order table, record layout and type numbers are the DX8's: all ten built-in memories are byte for byte the DX8 defaults.

- Header: the first two bytes are 0E 76 (DX8: E6 75); 55 04 E8 03 follow as on the DX8. This is how the model is told apart.
- Global block at 0x200: the DX8 positions hold the DX12 manual's limits (1200 W charge and 50 W discharge per channel; input 11.0 V, 65.0 A, 1700 W), so the setup is read the same way.
- Limits (DX12 manual V1.0.3): lithium and NiZn 12S, Pb 20S, LiHV charge 4.45 V, NiMH and NiCd discharge and Power output 50 V, log interval from 0.2 s. Currents stay at 30 A; the manual's 50 A is for synchronous mode only.
- Not checked: restoring a written file on a DX12, and USB.

## DX6 (assumed, no file seen)
Assumed to be the DX8 and DX12 layout. Header worked out as D2 75 55 04 E8 03: the first two bytes, read low byte first, are 30182 on the DX8 and 30222 on the DX12, ten per cell, giving 30162 for 6S. A file with any other header opens view only. Limits from the DX6 manual V1.0.2 (6S, Pb 12S, 32 A, 900 W charge and 40 W discharge per channel, input 9-33 V, Power output 28 V). One DX6 backup would settle the header and layout.

## 406 Duo and 4010 Duo
From one backup of each (2026-12-23). Size, order table, record layout, name handling and field offsets match the DX8 as far as checked: built-in memories hold the same defaults, and cell counts, capacities and currents agree with the memory names.

- The model name is null-terminated ASCII at 0x0E0A (`406DUO`, `4010DUO`), followed at 0x0E1A by what looks like the firmware build date.
- Battery type (+0x3D): 0 LiPo, 1 LiIo, 2 LiFe, 3 NiMH, 4 NiCd, 5 Pb, 6 NiZn, 7 LiHV. There is no LTO.
- 0x0000-0x01FF holds another table than the DX8 header. Not decoded.
- Limits differ from the DX8 (40 A, more or fewer cells). Those from the manuals (406DUO V1.2.0, 4010DUO V2.5, at icharger.pl) are in the profiles. Both backups hold things their manual lacks (LiHV, cycle mode 4), so their firmware is newer.
- Each model is a profile in `src/core/chargers.ts` (how to recognise it, type numbers, limits that differ).
- Conversion (`src/core/convert.ts`) adds copies of the target's own memories and writes only known settings into them. Battery types and values the target does not take are refused.
- The u16 at 0x0E00 (also at 0x0002) reads as the firmware version: 2109 in both 2.19 backups (builds `Jul  9 2020 16:43:26` on the 406, `16:14:34` on the 4010) and 2108 in the older 406 one (`Dec 12 2016`, taken to be 2.18).
- Editable, on those three builds only. Not checked by a one-setting diff or a restore on either charger.

## File map
| Offset | Size | Content |
|---|---|---|
| 0x0000 | 0x50 | Header: magic/version bytes, 10-digit ASCII serial-like string at 0x10, ~15 u16 values near 0x8000 from 0x20 (possibly calibration offsets, unverified) |
| 0x0050 | | Padding |
| 0x0200 | 0xB4 | Global settings block (partly decoded, see Charger setup) |
| 0x0A00 | 2 + N | Order table: byte0 = record count N, byte1 = pad, then N bytes = display order of records |
| 0x1200 | N x 0x100 | Memory records |
| after | | Erased up to 0x5A00 (room for 72 records; charger limit is 64 = 10 built-in + 54 custom per the DX8 manual) |

## Memory record (256 bytes)
Fields are packed: 16-bit values can sit at odd offsets (for example +0x8F). Setting names and ranges come from the DX8 English manual 1.0.2 (kept in the repo root). The authoritative list of mapped fields is `docs/fields.csv` / `src/core/fields.ts`; this page records the layout notes.

- +0x00 marker bytes: `00 00` = built-in slot, `AA 55` = user-saved (0x55AA read little-endian).
- +0x02 name, null-terminated, at most 29 chars ending by +0x1E; +0x1F is always 0. In user records byte +0x02 is often 0x00 (the leading letter is lost), so the text starts at +0x03.
- +0x28 u32 capacity in mAh (manual allows up to 999,900, so 4 bytes).
- +0x35 u8, the memory screen's Show switches, 1 = shown: bit 0 Charge, bit 1 Storage, bit 2 Discharge, bit 3 Cycle, bit 4 Balance Only [high, five diffs on a DX8]. Not checked on the Duos.
- +0x2C u8 auto save before the program runs (1 on). +0x37 u8 channel mode (0 asynchronous, 1 synchronous). +0x38 bit 0 save log to SD, bit 1 continue logging after completion [high, one change each on a DX8]. Not checked on the Duos.
- +0x39 u16 log interval in 0.1 s [medium, one diff].
- +0x3B u16 run counter, 0-999 [high, diffs: 0 -> 12 gave 0x0C, 0 -> 111 gave 0x6F]. Earlier guesses (cell count, nibbles, regen mode) were wrong.
- +0x3D u8 battery type, 0 LiPo, 1 LiIo, 2 LiFe, 3 LiHV, 4 LTO, 5 NiMH, 6 NiCd, 7 NiZn, 8 Pb, 9 Power [high].
- +0x3E u8 cell count, 0 = auto [high: 3S -> 3, 8S -> 8, Auto -> 0, manual 1-8S].
- +0x47 u8 charge mode: 0 Slow, 1 Normal, 2 Fast, 3 User [high, diffs]. Not Balance leaves it at 3 and sets +0x41 = 1.
- +0x4B..+0x4E u8 User-mode balance settings: +0x4B balance diff (mV), +0x4C over charge (mV), +0x4D set point (mV), +0x4E done delay (min) [high, one diff with unique values].
- +0x48 u8 balance start, volts below CV in 0.1 V (2 = CV-0.2 V, the manual default, 5 = CV-0.5 V, 11 = Always) [high, diffs].
- +0x2D u8 changed 0 -> 3 together with the Balance charge end setup (End Current AND Detect Balance); meaning not yet separated.
- Cycle, restore and storage bytes (confirmed by diffs unless noted): +0x84 restore time (min), +0x86 restore current (10 mA units), +0x88 cycle count, +0x8A cycle delay time (min), +0x8C cycle mode (0 CHG>DCHG, 1 DCHG>CHG, then CHG>DCHG CHG, DCHG>CHG DCHG, CHG>DCHG STO, DCHG>CHG STO in the manual's order, medium), +0x4F keep charging after done (flag, an earlier guess had it at +0x8C), +0x9E accelerated storage flag, +0x9F storage compensation in mV.
- Discharge safety timer: +0x93 u16 minutes (0 = off). Regenerative mode: +0x6A (0 off, 1 to input, 2 to channel). Regen to channel: +0x99 join flag (1 = battery, medium), +0x9A u16 voltage limit in mV (12000 default), +0x9C u16 current limit in 10 mA units (100 default).
- +0x42 is a bit field: bit 0 = Extra discharge enable, bit 1 = discharge Balance enable [high, restored on a DX8 and read on its screen]. Not checked on the Duos.
- +0x2D balance charge end setup, menu order: 0 OFF/ON (Current off, Balance on, default), 1 ON/OFF (Current on, Balance off; by elimination), 2 OR, 3 AND.
- +0x50 / +0x52 / +0x54 u16 charge mV per cell for LiPo / LiIo / LiFe; +0x56 / +0x58 / +0x5A storage mV; +0x5C / +0x5E / +0x60 discharge mV. LiHV is at +0xA6 (charge), +0xA8 (storage), +0xAA (discharge) and LTO at +0xAC, +0xAE, +0xB0. The LiPo slots are confirmed by diffs. The others were confirmed by restoring a file with unusual values on a DX8 and reading them on its screen (2026-12-23). The built-in LTO memory holds a storage voltage of 2.40 V, where the manual says 2.50.
- +0x7A / +0x7C u16 Pb charge / discharge mV per cell; +0xA1 / +0xA3 u16 NiZn charge / discharge mV per cell; +0x78 u16 NiMH and NiCd discharge mV for the whole pack [high, one diff each on a DX8].
- NiMH and NiCd charge: +0x43 mode (0 Normal, 1 Reflex; seen on NiMH), +0x6C delta V sensitivity (mV), +0x6E delta V delay (min), +0x70 trickle on, +0x72 u16 trickle current (10 mA), +0x74 u16 trickle timeout (min), +0x76 allow 0 V charging [high, diffs on a DX8]. Not checked on the Duos.
- Power memories: +0xB9 u16 output voltage (mV), +0xBB u16 output current (10 mA), +0xBD bit 0 lock, bit 1 auto start, bit 2 live update; +0x91 cut temperature and +0x8D safety timer as for charging [high, diffs on a DX8].
- +0x62 u16 charge current, 10 mA units; +0x64 u16 discharge current, 10 mA units.
- +0x66 u16 charge end current % (manual 1-50, default 10) [high, diffs].
- +0x68 u16 discharge end current % (manual 1-100, default 50; built-in LiIo..Power hold 50) [high, diff: 50 -> 30].
- +0x82 u16 charge restore lowest voltage in mV (default 1000) [high, diff: 1000 -> 1500].
- +0x8F u16 charge max capacity % (default 120, diff 150); +0x91 u16 charge cut temperature in 0.1 C (450, diff 600); +0x8D u16 charge safety timer in min (0 = off) [high, diff: off -> 60 min; the earlier +0x93 guess was wrong].
- +0x95 u16 discharge max capacity % (default 90); +0x97 u16 discharge cut temperature in 0.1 C (450) [medium, match defaults].
- +0x9A: see regen voltage limit above (12000 = 12 V default, 36500 = 36.5 V).
- +0xBC: constant tail `05 00 00 ff`, then 0xFF padding.
- Other bytes: mostly identical across records. Preserved untouched.

Voltage tables repeat for other chemistries inside every record, so the same layout serves all chemistries and field meaning depends on the battery type (+0x3D). Where Ni* and Pb values live is not yet mapped.

Charge mode (Slow / Normal / Fast / User / Not Balance) is not located yet. Hints: +0x41 is 1 in the two "Unbal" memories; +0x4F is 1 only in the custom 1.2 Ah memory, which uses slow balance.

Header byte 0x1B went from 0x00 to 0x0F in every backup saved after a charger-side change; meaning unknown. A stray byte appeared at +0x14 of record 10's name area in the options save.

## Charger setup (global block, DX8)
Offsets from the start of the file, u16 little-endian unless noted. The table is `src/core/system.ts`. Worked out from one DX8 state, the manual's ranges and the defaults in the Duo files; the owner found the values read this way on the Temp. & Fans, Output Power and Input Limit screens. Writing them has not been restore-tested.

- 0x202 shut down temperature, 0x204 fan on temperature, 0x206 power reduce temperature (stored positive: 100 = -10 C), all in 0.1 C. 0x20A fan off delay in minutes.
- Four input sources of 18 bytes at 0x230, 0x242, 0x254, 0x266: low voltage limit (0.1 V), current limit (0.1 A), charge power (W), regenerative on/off, regen voltage (0.1 V), regen current (0.1 A), regen power (W), regen capacity (u32 mAh, 0 = Ignore).
- 0x278/0x27A CH-1/CH-2 charge power limit, 0x27C/0x27E CH-1/CH-2 discharge power limit (W; which pair is which channel is inferred). 0x280 partiality (0 Same, 1 CH-1, one backup; 2 CH-2 by the owner's decision, not yet seen in a file).
- 0x294 anti-sparking of output port, 0x208 USB PD (on/off), 0x228 language (0 English, 1 German; Chinese 1 and 2 are presumably 2 and 3). One backup each, one setting changed.
- 0x200 temperature unit (0 Celsius, 1 Fahrenheit; the temperatures stay in Celsius).
- Beep tone: 0x216 done beep length (0 5 times, 1 30 s, 2 3 min, 3 always); on/off at 0x218 key, 0x21A hint, 0x21C alarm, 0x21E done; volumes at 0x220, 0x222, 0x224, 0x226 (limits assumed 1 to 10).
- LCD screen: 0x20C contrast, 0x20E brightness (0 to 32, default 16). Contrast 16 to 6 and brightness 16 to 0 were seen; brightness's top of 32 is assumed.
- Not located: the selected input source.
- Header: bytes 0x06-0x0F changed after a configuration was loaded on the charger (seen twice). Only 0x00-0x05 are used to recognise a DX8.

## Not known
- Checksum: none seen, not proven absent.
- The rest of the global settings block, header values, remaining record bytes.

## Mapping method
Change exactly one setting on the charger, save a new backup, run `node src/cli.ts diff a.bak b.bak`. The differing offsets identify that setting.
