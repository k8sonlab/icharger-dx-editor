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

## Capture from a model that is not known
`web/capture.html` (`src/core/capture.ts`) is a page for someone who has such a charger. It reads the model registers
without the serial number, both channels, the setup, the list and every listed memory, using the sizes the charger
reports, and saves them as a JSON file to send by hand. The only write is the memory selection, which is put back; it
is left out when a channel does not read as ready. What is refused or missing is named in the file. It has not been run
on any charger yet. A `.bak` saved by the same charger on the same day lets the two layouts be compared.

## Safety
- Reading writes only 0x8001, the memory selection. It is put back afterwards.
- `mayWrite()` lists every register and value that can be written: the memory selection, the 96 registers of the
  selected memory, the 33 of the memory list, the 90 of the charger setup, the order lock, and orders 3, 4 and 5.
  Starting a channel (order 1) is not in it.
- Writing needs a model and firmware listed in `WRITABLE`.
- A pull is refused unless both channels are ready and without current.
- After a missing answer the connection is dropped, so that a late reply is never taken for another one.
- The serial number is not kept and not saved.
- A new model is added to `MODELS` only after reading a real one.

## Writing a memory
Order of work in `writeMemory()`: both channels ready; select the memory; read it and stop unless it is what was pulled;
write 0x8C00 in blocks of at most 28 registers; 0x55AA to 0x8003 (unlock); order 5 to 0x8004 (save); 0 to 0x8003 (lock);
visit another memory, select this one again, read it and compare all 192 bytes; put the selection back.

The sequence comes from Junsi's document. Tried on one DX8 (firmware 1.19, 2026-12-23): one capacity was changed, read back
and restored. The other memories, the list and the setup stayed the same.

## Writing the charger setup
Order 3 comes from Junsi's document. Tried on one DX8 (firmware 1.19, 2026-12-23): a change was written and was still there after
the charger was unpowered. Not every setting has been written on a charger.

Order of work in `writeSystem()`: refuse unless every changed byte belongs to a writable setting of `system.ts` and the new
value is within its limits (limits are skipped only when an earlier write is undone); both channels ready; read 0x8400 and
stop unless it is what was pulled; write it in blocks of at most 28 registers; unlock; order 3; lock; read it and compare
all 180 bytes. When the charger holds any other block than the old or the new one, the old one is put back at once.

The memory check visits another memory to make sure that it does not read back its own copy. The setup has no such step,
so a matching read does not prove that it was stored. To check on the charger: the values in the System Menu, and that
they are still there after it is unpowered.

## Adding a memory
`addMemory()` selects the first free slot, stores the memory there (order 5) and checks it. Only then does it write
the list at 0x8800, in blocks of 28 and 5 registers, store it with order 4 and read it back. If the charger holds any
other list than the old or the new one, the old list is put back at once. 

## Deleting a memory
Seen on the DX8 when a memory was deleted with its own menu (2026-12-23): the count went down, the entries after the
deleted one moved up and the last entry became 0xFF. No other memory changed its slot, and the deleted one's bytes stayed
where they were. So the slots in the list can have gaps. `deleteMemory()` writes the same list.

Tried on the same DX8: a memory was added in the free slot, and another was deleted, put back and deleted again. A separate
read showed the expected list, with all other memories and the setup unchanged. Restoring a `.bak` with a gap has not been tried.

Tried on one DX8 (firmware 1.19, 2026-12-23): a copy was added as memory 22. A separate read showed it in the list, with
the other 21 memories and the setup unchanged.

## To check
- A changed value (not only a name) as shown on the charger's screen, and changing one from the browser. The tries above ran
  the same code from Node.js; from the browser, a memory was deleted on a real DX8.
- Selected input source: register 0x8417 (23) should match 0x22E in a `.bak`. Change it once to confirm.
- DX12: its device ID and block sizes.
