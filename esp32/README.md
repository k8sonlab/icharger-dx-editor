# iCharger bridge for ESP32-S3

Reads an iCharger over USB and publishes what it reads to your MQTT server: live values, states, alerts, the
charger setup and the memories. It does not change anything on the charger and takes no MQTT commands yet. The only
thing it writes is which memory is selected, which is needed to read one.

**Not tried on a charger or a board yet.** It builds, and its protocol code passes tests against the same fake charger
as the web editor. DX8 and DX12 are read in full; another model only gives its live values.

## Wiring (ESP32-S3 Super Mini)
The S3 is needed: the C3 Super Mini has no USB host.

- The board's USB-C port goes to the charger's USB port: the charger's usual cable, with a USB-C OTG adapter on the
  board's end if the cable ends in USB-A.
- Power the board through its **5V** and **GND** pins from a 5 V supply (500 mA or more). On the usual Super Mini the 5V pin
  is wired straight to the USB-C connector, so the charger gets its 5 V from there. This comes from published pinouts and
  schematics; boards differ, so measure 5 V on the USB-C side if the charger does not show up.
- Never connect the 5 V supply and a computer at the same time: with no diode, they would feed each other.
- The usual board is an ESP32-S3FH4R2 (4 MB flash). The firmware needs 4 MB and no PSRAM.
- USB D- is GPIO19 and D+ is GPIO20. The log comes out of the **TX** pin (GPIO43) at 115200 baud, not over USB.

## Flashing
Take 5 V off the pins. Hold **BOOT**, plug the board into the computer, let go. Then either

- in Chrome or Edge, open <https://espressif.github.io/esptool-js/>, connect, and write `icharger-bridge-s3.bin` at address `0x0`, or
- `python -m esptool --chip esp32s3 write_flash 0x0 icharger-bridge-s3.bin`

To build it yourself, with [ESP-IDF](https://docs.espressif.com/projects/esp-idf/) 5.5:

    cd esp32
    idf.py build
    idf.py merge-bin -o icharger-bridge-s3.bin   # written to build/

## Setup
1. Without settings the bridge opens the Wi-Fi network `icharger-bridge-xxxx`, password `icharger-setup`.
2. Join it and open <http://192.168.4.1>.
3. Enter your Wi-Fi (2.4 GHz), the MQTT server, the topic prefix and a password for this page. Save. The time server is
   `pool.ntp.org` unless you give your own.

The page is then at the address your router gives the bridge (also in the `bridge` topic), user `admin`. When the Wi-Fi
cannot be joined for a minute, the setup network opens again. Holding **BOOT** for five seconds erases all settings.

The page is plain HTTP, and the settings, passwords included, are stored unencrypted on the board.

## Reading the memories
Reading selects each memory on the charger in turn. That most likely froze one DX8 whose screen was in use, so it happens
only when you ask: a short press of **BOOT**, or the button on the page. Both channels must be ready, and reading stops
when one is started. "Also read the memories when a charger is plugged in" on the page makes it automatic.

## Topics
All under your prefix (default `icharger`). Channels are `ch/1` and `ch/2`.

| Topic | Retained | Content |
|---|---|---|
| `status` | yes | `online` or `offline` (set by the server when the bridge is gone) |
| `bridge` | yes | firmware version, address, signal, uptime, free memory; every 30 s |
| `charger` | yes | `connected`, `responding`, `model`, `firmware` |
| `ch/N/state` | yes | `ready`, `starting`, `charging`, `discharging`, `balancing`, `busy`, `question`, `error`, `stopped`, `finished`, `not_running`, `offline` |
| `ch/N/alert` | yes | `{"active":false}`, or `type` `error` (`code`, `text`), `question` (`number`, `text`), `finished` (`capacity_mAh`, `time_s`) or `connection_lost` |
| `ch/N/live` | no | `control_status` and `control` (see below), current, voltages, power, mAh, time, temperatures, cells, resistance, balancing; every 2 s |
| `events` | no | every change of state and of the connection, and the result of reading memories |
| `setup` | yes | charger settings, read with the memories |
| `memories` | yes | the list: `slot`, `position`, `name`, `type` |
| `memory/SLOT` | yes | one memory with all its settings; emptied when the slot is free |

`control_status` is the number of what limits the channel, and `control` its name on the charger's screen: `O.CV` 1,
`B.CV` 2, `O.CC` 3, `C.CP` 4, `C.TP` 5, `I.CV` 6, `I.CC` 7, `I.CP` 8, `O.AP` 9, `O.BV` 10, `O.BC` 11, `O.PC` 12 (2, 3 and 4
read off a charger, the rest from the order of the table in the DX8 manual, which the owner takes as right). `control` is `null` for 0, for a higher number and when nothing runs.

The `text` of an error is the DX8 manual's message for the code's high byte (1280 is number 5, `Low battery voltage`).
Only that one has been seen; a number the manual does not list comes without `text`.

`live` and `events` carry `time`, in milliseconds since 1970, once the clock has been set from the time server. Until
then they have none.

Events that happen while the server cannot be reached are kept (the last 32) and sent afterwards. `cmd/` is reserved for
commands; nothing listens there yet.

**For monitoring:** alert on `ch/+/alert` with `active` true, and also on `status` being `offline` or `charger` having
`responding` false: silence otherwise looks like all is well.

## Code
`main/core` holds what is read and published, in plain C; `tests/esp32.test.ts` runs it on a computer against the web
editor's fake charger. `main/core/fields_gen.h` is generated from `src/core`: run `npm run esp32:fields` after changing
a setting there (the tests check it). The rest of `main` is Wi-Fi, MQTT, USB and the setup page.
