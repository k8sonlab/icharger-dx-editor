# USB access

Source: Junsi's "iCharger MODBUS Protocol (V2.1)", written for the Duo models, plus reads from one DX8 and one
DX12, both on firmware 1.19 (2026-12-23). The code is `src/core/usb.ts` (protocol) and `web/hid.ts` (browser).

## Models
| Model | Device ID | Firmware | Over USB |
|---|---|---|---|
| DX8 | 0xA6 | 1.19 | read and write |
| DX12 | 0xA7 | 1.19 | read and write |

This is the `usb` entry of each profile in `src/core/chargers.ts`. The start page takes its list from there. The DX12 answers
at the same addresses with the same block sizes, its built-in memories read like the DX8's, and every setup value was within
the DX12's limits. The model comes from the device ID, because the file header that tells them apart is not found over USB.

## Transport
USB HID, vendor 0x0483, product 0x5751. Several models share this ID, so the model is read from register 0.
Reports are 64 bytes without a report ID: length, frame type 0x30, then a Modbus request or reply. Functions 3, 4
and 16 exist. A report holds at most 30 registers. Registers are sent high byte first; swapping each pair gives the
bytes as they are in a `.bak`.

## Addresses
| Address | Function | Content | In a DX8 `.bak` |
|---|---|---|---|
| 0x0000 | 4 | Device ID, serial number (6 registers), firmware (1109 = 1.19), hardware, size of the setup block (180), size of a memory (192) | firmware at 0x02, hardware at 0x04 |
| 0x0100, 0x0200 | 4 | Live values of channel 1 and 2 | |
| 0x8000 | 3, 16 | Control. 0x8001 selects the memory seen at 0x8C00 | |
| 0x8400 | 3, 16 | Charger setup, 90 registers | 0x0200 |
| 0x8800 | 3, 16 | Memory count and order, 33 registers | 0x0A00 |
| 0x8C00 | 3, 16 | The selected memory, 96 registers | first 192 bytes of a record |

The match with the `.bak` was checked by content (known defaults, input sources, limits, list, end of record), not by
comparing a `.bak` and a USB read of the same charger at the same time. The file header, 0x0000 to 0x01FF, was not
found over USB, so a USB backup is not a complete `.bak`.

Live values, by register offset: 4 current (10 mA, signed), 5 input and 6 output voltage (mV), 7-8 capacity (mAh),
9 internal and 10 external temperature (0.1 C), 11-26 cell voltages (mV; 0x8000 for cells the model does not have, so a DX8 uses 8 and a DX12 12), 55 run status (0 = ready), 56 error.
0x8000 means "no value". Cell voltages have not been read from a pack with a balance lead yet; the current's scale was checked with a charge (see Stopping a channel).

## Safety
- Reading writes only 0x8001, the memory selection. It is put back afterwards.
- `mayWrite()` lists every register and value that can be written: the memory selection, the 96 registers of the
  selected memory, the 33 of the memory list, the 90 of the charger setup, the order lock, the channel selection, and orders 0 (stop), 3, 4 and 5.
  Starting a channel (order 1) is not in it.
- Writing needs a firmware listed under `usb.write` in the charger's profile.
- A pull is refused unless both channels are ready and without current. The page then stays connected and reads only the
  info and live registers, until the person asks for the memories.
- After a missing answer the connection is dropped, so that a late reply is never taken for another one.
- The serial number is not kept and not saved.
- A model gets a `usb` entry only after reading a real one, and a firmware under `write` only after writing to a real one.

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

## Moving memories
`writeOrder()` takes the same memories in another order: both channels ready; read 0x8800 and stop unless it is what was
pulled; write it, store it with order 4 and compare all 66 bytes, as for `addMemory()`. No memory is selected or written.
Tried on one DX12 (firmware 1.19, 2026-12-23) from Node.js: a memory was moved and put back, with all memories and the setup unchanged.

## Deleting a memory
Seen on the DX8 when a memory was deleted with its own menu (2026-12-23): the count went down, the entries after the
deleted one moved up and the last entry became 0xFF. No other memory changed its slot, and the deleted one's bytes stayed
where they were. So the slots in the list can have gaps. `deleteMemory()` writes the same list.

Tried on the same DX8: a memory was added in the free slot, and another was deleted, put back and deleted again. A separate
read showed the expected list, with all other memories and the setup unchanged. Restoring a `.bak` with a gap has not been tried.

Tried on one DX8 (firmware 1.19, 2026-12-23): a copy was added as memory 22. A separate read showed it in the list, with
the other 21 memories and the setup unchanged.

## Tried on a DX12
On one DX12 (firmware 1.19, 2026-12-23), with the same code from Node.js: a memory was added, its capacity changed, and the
memory deleted; the key tone volume was changed by one step and put back. Each step was read back. A separate read
afterwards showed the list, all ten memories and the setup exactly as before.

## Stopping a channel
From Junsi's document: 0x8002 selects the channel (0 = CH-1, 1 = CH-2), order 0 stops it. `stopChannel()` selects the channel,
reads the selection back, unlocks, gives order 0, locks, waits until the current is 0 and puts the selection back.

Run status, as seen on one DX12 (firmware 1.19, 2026-12-23) with a 1S LiPo on each channel:

| Status | Meaning |
|---|---|
| 0 | ready |
| 1 | a program is open but nothing runs: for a second or two after a start, and after a stop |
| 7 | charging |
| 13 | discharging |

The first stop ends the current within a second, only on the selected channel, and leaves the results (status 1). A second
stop clears them (status 0). So `stopChannel()` sends nothing to a channel that is stopped already, and `clearChannel()` is an
order of its own. A stop given while a channel is still starting counts only when status 1 then holds for about 2.4 s, because
the current is 0 either way. A run also raises the run counter of the memory, so that memory then differs from what was read before.
What a charge that ends by itself, or a rest between cycles, reports has not been seen. The DX8 is not listed under `usb.stop` until it was tried there.
The owner used both buttons on the page with the same DX12, and they worked.

The current's scale fits: 9 mAh in 63 s at a reading of 0.49 to 0.50 A.

## To check
- A changed value (not only a name) as shown on the charger's screen, and changing one from the browser. The tries above ran
  the same code from Node.js; from the browser, a memory was deleted on a real DX8.
- Selected input source: register 0x8417 (23) should match 0x22E in a `.bak`. Change it once to confirm.
- DX12: a written value as shown on its screen, writing from the browser, cell voltages of a pack with a balance lead, and the current next to the charger's own screen.
