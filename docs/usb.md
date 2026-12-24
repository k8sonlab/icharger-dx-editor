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

Live values, by register offset: 0-1 run time (ms), 2-3 power (10 mW, signed), 27-34 balancing (a byte for each cell, cell 1 in the low byte of 27, as Data Explorer reads it; the owner saw the page match the screen of a DX12 with a 3S LiPo on 2026-12-24, as did the cell voltages and resistances), 53 cycles, 54 control status (what limits the current: O.CC, O.CV, I.CC and so on, neither the manuals nor Junsi's protocol document gives the numbers; they follow the DX8 manual's table "Status Indication of Channel Control", left column and then right. Read off the screen by the owner, 2026-12-24: 0 = nothing shown, 2 = B.CV, 3 = O.CC, 4 = C.CP. Taken from the manual's order only, not seen on a charger: 1 = O.CV, 5 = C.TP, 6 = I.CV, 7 = I.CC, 8 = I.CP, 9 = O.AP, 10 = O.BV, 11 = O.BC, 12 = O.PC. The owner said to take the order as right, so the page names them like the others; the debug log records the numbers), 35-50 resistance of each cell, 51 of all cells and 52 of the wires (0.1 mOhm; assumed,
not compared with the screen yet), 4 current (10 mA, signed), 5 input and 6 output voltage (mV), 7-8 capacity (mAh),
9 internal and 10 external temperature (0.1 C), 11-26 cell voltages (mV; 0x8000 for cells the model does not have, so a DX8 uses 8 and a DX12 12), 55 run status (0 = ready), 56 error.
0x8000 means "no value". Cell voltages have not been read from a pack with a balance lead yet; the current's scale was checked with a charge (see Stopping a channel).

## Capture from a model that is not known
`web/capture.html` (`src/core/capture.ts`) is a page for someone who has such a charger. It reads the model registers
without the serial number, both channels (also their whole blocks of 256 registers, to find values such as the
charge of each cell, which the DX12 shows on its screen but which is not among the known 58), the setup, the list and every listed memory, using the sizes the charger
reports, and saves them as a JSON file to send by hand. The only write is the memory selection, which is put back; it
is left out when a channel does not read as ready. What is refused or missing is named in the file. It has not been run
on any charger yet. Selecting memories while the charger's screen is used most likely froze a DX8, so the page asks to leave the
charger alone, and checks that both channels are still ready before each selection. A `.bak` saved by the same charger on the same day lets the two layouts be compared.

## Safety
- Reading writes only 0x8001, the memory selection. It is put back afterwards.
- `mayWrite()` lists every register and value that can be written: the memory selection, the 96 registers of the
  selected memory, the 33 of the memory list, the 90 of the charger setup, the order lock, the program (0 to 2) and channel selection, the two limits at 0x8005, and orders 0 (stop), 1 (run), 2 (modify), 3, 4, 5, 8 (yes) and 9 (no).
  Order 1 is refused outside `startChannel()`, order 2 outside `changeLimits()`, and order 8 outside `answerQuestion()`.
- Writing needs a firmware listed under `usb.write` in the charger's profile.
- A pull is refused unless both channels are ready and without current. After connecting to a charger that is in use, the person can
  have them read all the same (`usb.readRunning`). Tried by the owner on one DX8 (firmware 1.19, 2026-12-24) during a charge, after which the other
  channel was started; switched on for the DX12 as well, but not tried there. It compares the running channel after each memory and stops it when its current jumps or turns. After connecting, the page reads only the
  info and live registers. Nothing is written, not even a memory selection, until the person asks for the memories or gives an order.
- An answer is waited for 3 seconds. After a missing one nothing more is sent, so that a late reply is never taken for another one. Only reading tries again:
  `recover()` waits until a late reply must have come, then checks that the same model answers. Reading the memories sends an unanswered read, or memory
  selection, at most twice more, unless a Stop waits: that goes first, and the memory selection is then not put back. Writes and orders are never repeated. The live values are given up after five tries in a row without an answer; a charger
  that answers with something unusable stays connected, and each channel is shown by itself.
- The page keeps a debug log of odd, slow, late, refused and missing answers, status changes and why a connection ended (`web/usblog.ts`). Of a reply only
  the first four bytes are logged, and of a write the value only for the control registers, so no serial number or memory contents. It lives in the page until it is reloaded, and is only saved by the person.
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
| 2, 5 | checks before the program begins |
| 7 | charging |
| 13 | discharging |
| 17 | balance only (named by the owner, 2026-12-24) |
| 41 | ended by an error, which waits on the screen; a stop dismisses it |

The error code (register 56) stays after that, also during the next run, so only status 41 tells of an error. Its high byte seems to be the number in the DX8 manual's "Error Messages" (02XX to 32XX; 1280 = 05XX, low battery voltage, seen with no battery). The page shows that message with the code. Only 05XX has been seen on a charger. Started without a
battery, the code is 1280.

The first stop ends the current within a second, only on the selected channel, and leaves the results (status 1). A second
stop clears them (status 0). So `stopChannel()` sends nothing to a channel that is stopped already, and `clearChannel()` is an
order of its own. A run also raises the run counter of the memory, so that memory then differs from what was read before.
A program that ends by itself reports status 40, and keeps its results (seen on a DX8, firmware 1.19, 2026-12-24, after a storage of 26 seconds). The old error
code stays there too. The owner's page lost its connection at the end of a charge before that status was known; no missed answer showed in a recording of
the end of a storage. With status 40 known and `recover()` in place, the owner saw the page say Finished and stay connected on the same DX8. What a rest between cycles reports has not been seen.
The owner used both buttons on the page with the same DX12, and on one DX8 (firmware 1.19, 2026-12-24), and they worked.

The current's scale fits: 9 mAh in 63 s at a reading of 0.49 to 0.50 A.

## Starting a channel
Listed under `usb.start`: the DX8 and DX12 with firmware 1.19.

0x8000 selects the program (0 charge, 1 storage, 2 discharge; 3 cycle and 4 balance are not used), 0x8001 the memory,
0x8002 the channel; order 1 starts. `startChannel()` first makes sure that the channel is ready and that the list and the memory
on the charger are what the page shows (only the run counter may differ), and reads the selection back. It then
watches the channel for 20 seconds, because the current takes about 25 seconds to rise. A wrong direction, too much
current or voltage, an error code or no start ends in a stop. A stop can take up to a second to show, so another one is given
only when the channel runs again after it, or still runs four seconds later: a second stop clears the results. `planStart()` holds what must fit beforehand: lithium types only,
a number of cells that fits the measured voltage, and no program that uses both channels. With Cells on Auto
the number is counted from the balance lead, whose cells must each fit the type and add up to the channel's voltage within 0.3 V
(not tried on a charger); without a balance lead, Auto is refused.

The owner tried it from the page on one DX12 and one DX8 (firmware 1.19, 2026-12-24) with 1S LiPos: charge, storage and discharge, stopping them,
and a charge on both channels with only one of them stopped. Not tried: packs of more cells, a balance lead, and other lithium types.

In a start, 0x8001 is the slot, not the place in the list: with number 1 a DX12 (firmware 1.19, 2026-12-24, twice, no battery) ran slot 1,
which was at position 2, as its run counter shows. A DX8 (firmware 1.19, same day, once, no battery) did the same: slot 1
ran, which was at position 12. This is `usb.startBy`; for a model without it, only a memory where both are the same can be started.

### Changing the limits of a charge or discharge (not tried on a charger)
Junsi's later document (4010 Duo, 2019-09-11) calls order 2 "Modify the limited current and voltage parameters when
running", with "Limit current" at 0x8005 and "Limit voltage" at 0x8006, without units. `changeLimits()` selects the
channel, reads both registers and goes on only when the first is the expected current in 10 mA or in mA and the second the
memory's voltage in mV (full charge, or for a discharge the end voltage), per cell or for the pack. It writes the new
current, and the voltage in the form it was read (changed only for a discharge, never below the memory's), gives order 2 and
watches the current for 12 seconds. A current above both the old and the new limit, or anything else `beyond()` refuses,
stops the channel. What the registers hold is written to the USB debug log. The page offers it only with `?amps` in the
address, for a charge or discharge it started itself. A discharge is also stopped 0.1 V a cell below the lowest voltage of its type. To try: a small pack, lower the amps, and compare with the charger's screen.
Once it works on a model, record the units here and drop the switch.

### Questions of the charger
A channel can wait at run status 11 or 12 for an answer to a question on the charger's screen; register 57 then holds its number. The number can follow up to a second after the status. At other times
that register holds other values (0x0100, 0x4000 and 0x7000 were seen). The high byte
stays set with a question: channel 2 of a DX8 gave 0x7012 for question 18, so only the low byte is the number, and 0 means no question. It counts only
while the channel is not ready and no current flows. What the high byte means is not known. Orders 8 (yes) and 9 (no) answer it for the selected channel.
Seen on one DX8 (firmware 1.19, 2026-12-24) with a storage on a 1S LiPo without a balance lead: number 18, "Check Cells: User Set 01S, Auto Check 01-02S.
Yes can run by user set". Order 8 was accepted, and the storage began two to three seconds later (status 12, then 13) while the other channel kept charging.
The owner then used both No and Yes on the page with the same DX8, and they worked. Stop while a question waits has not been tried. The numbers on the screen do not come over USB. Number 1, on channel 2 of the same DX8 at status 12: "Regenerative DCHG: Input type don't support! Yes normal dchg, No stop". The owner answered it from the page, and it worked.
Known questions are in `QUESTION`. For others the page shows the number, asks the person to read the text on the charger first, and keeps the number after the answer. How to add one: `.claude/skills/charger-question/SKILL.md`.

### Trying it on a real charger
Open the page from your own test server as `http://localhost:4173/?trial`. That shows Stop and Start for every model and firmware that can be
written to. It has no effect on the published site. Stay at the charger, with a finger near its own stop button.

1. No battery: start memory number 1 with a list in which slot 1 is not at position 1, stop, clear, and read
   which memory's run counter went up. Set `usb.startBy` to that. Done for the DX12 and DX8.
2. One 1S battery on CH-1: start a charge on the charger. Stop and clear it from the page.
3. The same battery: start a charge from the page, then stop. Again, and stop within the first second.
4. The same for storage and discharge. The current must be negative when it discharges.
5. A charge on CH-1 and one on CH-2, then stop one: the other must go on.
6. List the firmware under `usb.stop` and `usb.start` for that model only.

## To check
- A changed value (not only a name) as shown on the charger's screen, and changing one from the browser. The tries above ran
  the same code from Node.js; from the browser, a memory was deleted on a real DX8.
- Selected input source: register 0x8417 (23) should match 0x22E in a `.bak`. Change it once to confirm.
- DX12: a written value as shown on its screen, writing from the browser, cell voltages of a pack with a balance lead, and the current next to the charger's own screen.
