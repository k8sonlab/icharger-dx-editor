// Reading a charger over USB: Modbus inside 64-byte HID reports, as in src/core/usb.ts (see docs/usb.md).
// Plain C with no ESP-IDF calls, so that it also runs in the tests on a computer.
//
// The only register that can be written is the memory selection, through chg_select_memory(). There is no other
// write function, so nothing here can change or start anything on the charger.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define IC_REPORT_SIZE 64
#define IC_USB_VENDOR 0x0483
#define IC_USB_PRODUCT 0x5751 // shared by several models, so the model is read from the charger
#define IC_SYSTEM_BYTES 0xb4
#define IC_MEMORY_BYTES 0xc0
#define IC_MAX_MEMORIES 64
#define IC_ORDER_BYTES (2 + IC_MAX_MEMORIES)
#define IC_MAX_CELLS 16

#define IC_FN_HOLDING 3
#define IC_FN_INPUT 4
#define IC_SYSTEM_ADDRESS 0x8400
#define IC_ORDER_ADDRESS 0x8800
#define IC_MEMORY_ADDRESS 0x8c00
#define IC_SELECT_MEMORY_ADDRESS 0x8001

/** Carries whole reports. */
typedef struct {
  bool (*send)(void *ctx, const uint8_t report[IC_REPORT_SIZE]);
  /** The next report, or false when none came in time. */
  bool (*receive)(void *ctx, uint8_t report[IC_REPORT_SIZE], int timeout_ms);
  void (*drain)(void *ctx); // drops reports that arrived without being asked for
  uint32_t (*now_ms)(void *ctx);
  void (*sleep_ms)(void *ctx, int ms);
  void *ctx;
} chg_link_t;

typedef struct {
  chg_link_t link;
  int timeout_ms;
  bool failed;      // an answer was missed: a late one could be taken for the next one, until chg_recover()
  uint16_t id;      // the device ID of the first answer
  char error[64];   // why the last call returned false
} chg_charger_t;

typedef struct {
  uint16_t device_id, firmware, hardware, system_bytes, memory_bytes;
} chg_info_t;

typedef struct {
  uint16_t run; // 0 = ready; see state.h
  uint16_t error;
  uint16_t control; // what limits the channel now, as on the charger's screen; 0x8000 for none
  double input_v, output_v, current_a; // the current is negative while discharging
  uint32_t capacity_mah;
  double internal_c, external_c;
  int cell_count;
  uint16_t cells_mv[IC_MAX_CELLS]; // only the cells that are connected
  double cells_mohm[IC_MAX_CELLS];
  uint8_t question; // the number of the question that waits on the charger's screen, or 0
  double time_s, power_w, pack_mohm, line_mohm;
  bool balancing;
  uint16_t cycles;
} chg_status_t;

void chg_init(chg_charger_t *c, chg_link_t link, int timeout_ms);
bool chg_read(chg_charger_t *c, uint8_t fn, uint16_t address, int count, uint16_t *out);
/** Holding registers as the bytes a .bak has: low byte first. `length` is even. */
bool chg_read_bytes(chg_charger_t *c, uint16_t address, int length, uint8_t *out);
/** Picks the memory that the next read of 0x8C00 returns, and checks that it was picked. */
bool chg_select_memory(chg_charger_t *c, int slot);
bool chg_info(chg_charger_t *c, chg_info_t *out);
/** `channel` is 1 or 2. */
bool chg_channel(chg_charger_t *c, int channel, chg_status_t *out);
/** After a missed answer: waits until a late reply must have come, then checks that the same charger answers. */
bool chg_recover(chg_charger_t *c);
