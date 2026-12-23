# USB access

Source: Junsi's "iCharger MODBUS Protocol (V2.1)", written for the Duo models, plus reads from one DX8 on firmware
1.19 (2026-12-23). The code is `src/core/usb.ts` (protocol) and `web/hid.ts` (browser).

## Transport
USB HID, vendor 0x0483, product 0x5751. Several models share this ID, so the model is read from register 0.
Reports are 64 bytes without a report ID: length, frame type 0x30, then a Modbus request or reply. Functions 3, 4
and 16 exist. A report holds at most 30 registers. Registers are sent high byte first; swapping each pair gives the
bytes as they are in a `.bak`.

## Addresses
| Address | Function | Content | In a DX8 `.bak` |
|---|---|---|---|
| 0x0000 | 4 | Device ID (DX8: 0xA6), serial number (6 registers), firmware (1109 = 1.19), hardware, size of the setup block (180), size of a memory (192) | firmware at 0x02, hardware at 0x04 |
| 0x0100, 0x0200 | 4 | Live values of channel 1 and 2 | |
| 0x8000 | 3, 16 | Control. 0x8001 selects the memory seen at 0x8C00 | |
| 0x8400 | 3, 16 | Charger setup, 90 registers | 0x0200 |
| 0x8800 | 3, 16 | Memory count and order, 33 registers | 0x0A00 |
| 0x8C00 | 3, 16 | The selected memory, 96 registers | first 192 bytes of a record |

The match with the `.bak` was checked by content (known defaults, input sources, limits, list, end of record), not by
comparing a `.bak` and a USB read of the same charger at the same time. The file header, 0x0000 to 0x01FF, was not
found over USB, so a USB backup is not a complete `.bak`.

Live values, by register offset: 4 current (10 mA, signed), 5 input and 6 output voltage (mV), 7-8 capacity (mAh),
9 internal and 10 external temperature (0.1 C), 11-18 cell voltages (mV), 55 run status (0 = ready), 56 error.
0x8000 means "no value". Read on a DX8 without a battery only; the scale of the current is not confirmed yet.

## Safety
- The only register written is 0x8001, the memory selection. It is put back afterwards. There is no general write
  function on purpose.
- A pull is refused unless both channels are ready and without current.
- After a missing answer the connection is dropped, so that a late reply is never taken for another one.
- The serial number is not kept and not saved.
- A new model is added to `MODELS` only after reading a real one.

## To check
- Selected input source: register 0x8417 (23) should match 0x22E in a `.bak`. Change it once to confirm.
- DX12: its device ID and block sizes.
