#include "charger.h"
#include <stdio.h>
#include <string.h>

#define FRAME_TYPE 0x30
#define WRITE 0x10
#define MAX_READ 30 // registers in one report
#define NO_VALUE 0x8000

void chg_init(chg_charger_t *c, chg_link_t link, int timeout_ms) {
  memset(c, 0, sizeof *c);
  c->link = link;
  c->timeout_ms = timeout_ms;
}

/** Sends one request and waits for the answer to it. `matches` says whether a reply fits the request. */
static bool exchange(chg_charger_t *c, const uint8_t *pdu, int length, bool (*matches)(const uint8_t *reply, const uint8_t *pdu), uint8_t reply[IC_REPORT_SIZE]) {
  if (c->failed) return false;
  uint8_t report[IC_REPORT_SIZE] = { 0 };
  report[0] = (uint8_t)(length + 2);
  report[1] = FRAME_TYPE;
  memcpy(report + 2, pdu, (size_t)length);
  c->link.drain(c->link.ctx);
  uint32_t began = c->link.now_ms(c->link.ctx);
  if (!c->link.send(c->link.ctx, report)) {
    c->failed = true;
    snprintf(c->error, sizeof c->error, "The request could not be sent");
    return false;
  }
  for (;;) {
    int left = c->timeout_ms - (int)(c->link.now_ms(c->link.ctx) - began);
    if (left <= 0 || !c->link.receive(c->link.ctx, reply, left)) break;
    if (reply[1] != FRAME_TYPE) continue; // log output for other software
    if (reply[2] == (pdu[0] | 0x80)) {
      snprintf(c->error, sizeof c->error, "The charger refused a request (code %u)", reply[3]);
      return false;
    }
    if (reply[2] == pdu[0] && matches(reply, pdu)) return true;
  }
  c->failed = true;
  snprintf(c->error, sizeof c->error, "The charger did not answer");
  return false;
}

static bool is_read_reply(const uint8_t *r, const uint8_t *pdu) { return r[3] == pdu[4] * 2; }

bool chg_read(chg_charger_t *c, uint8_t fn, uint16_t address, int count, uint16_t *out) {
  if (fn != IC_FN_HOLDING && fn != IC_FN_INPUT) return false;
  for (int done = 0; done < count;) {
    int n = count - done < MAX_READ ? count - done : MAX_READ;
    uint16_t at = (uint16_t)(address + done);
    const uint8_t pdu[5] = { fn, (uint8_t)(at >> 8), (uint8_t)at, 0, (uint8_t)n };
    uint8_t r[IC_REPORT_SIZE];
    if (!exchange(c, pdu, sizeof pdu, is_read_reply, r)) return false;
    for (int i = 0; i < n; i++) out[done + i] = (uint16_t)((r[4 + 2 * i] << 8) | r[5 + 2 * i]);
    done += n;
  }
  return true;
}

bool chg_read_bytes(chg_charger_t *c, uint16_t address, int length, uint8_t *out) {
  uint16_t regs[IC_MEMORY_BYTES / 2]; // the largest block that is read
  if (length % 2 || length > IC_MEMORY_BYTES || !chg_read(c, IC_FN_HOLDING, address, length / 2, regs)) return false;
  for (int i = 0; i < length / 2; i++) {
    out[2 * i] = (uint8_t)regs[i];
    out[2 * i + 1] = (uint8_t)(regs[i] >> 8);
  }
  return true;
}

static bool is_write_reply(const uint8_t *r, const uint8_t *pdu) { return r[3] == pdu[1] && r[4] == pdu[2] && r[6] == pdu[4]; }

bool chg_select_memory(chg_charger_t *c, int slot) {
  if (slot < 0 || slot >= IC_MAX_MEMORIES) return false;
  const uint8_t pdu[8] = { WRITE, IC_SELECT_MEMORY_ADDRESS >> 8, IC_SELECT_MEMORY_ADDRESS & 0xff, 0, 1, 2, 0, (uint8_t)slot };
  uint8_t r[IC_REPORT_SIZE];
  uint16_t now;
  if (!exchange(c, pdu, sizeof pdu, is_write_reply, r) || !chg_read(c, IC_FN_HOLDING, IC_SELECT_MEMORY_ADDRESS, 1, &now)) return false;
  if (now == slot) return true;
  snprintf(c->error, sizeof c->error, "The charger did not select memory %d", slot);
  return false;
}

bool chg_info(chg_charger_t *c, chg_info_t *out) {
  uint16_t r[11]; // 1 to 6 are the serial number, which is not kept
  if (!chg_read(c, IC_FN_INPUT, 0, 11, r)) return false;
  if (!c->id) c->id = r[0];
  *out = (chg_info_t){ .device_id = r[0], .firmware = r[7], .hardware = r[8], .system_bytes = r[9], .memory_bytes = r[10] };
  return true;
}

static int16_t s16(uint16_t v) { return (int16_t)v; }
static double mohm(uint16_t v) { return v == NO_VALUE ? 0 : v / 10.0; }

bool chg_channel(chg_charger_t *c, int channel, chg_status_t *out) {
  uint16_t r[58];
  // The charger now and then answers with its "no value" mark instead of a status.
  for (int i = 0; ; i++) {
    if (!chg_read(c, IC_FN_INPUT, (uint16_t)(channel * 0x100), 58, r)) return false;
    if (r[55] != NO_VALUE) break;
    if (i == 3) {
      snprintf(c->error, sizeof c->error, "Channel %d gave no status", channel);
      return false;
    }
  }
  memset(out, 0, sizeof *out);
  out->run = r[55];
  out->error = r[56];
  out->control = r[54];
  out->input_v = r[5] / 1000.0;
  out->output_v = r[6] / 1000.0;
  out->current_a = s16(r[4]) / 100.0;
  out->capacity_mah = ((uint32_t)r[8] << 16) | r[7];
  out->internal_c = s16(r[9]) / 10.0;
  out->external_c = s16(r[10]) / 10.0;
  for (int i = 0; i < IC_MAX_CELLS; i++) {
    if (r[11 + i] == 0 || r[11 + i] >= 6000) continue;
    out->cells_mv[out->cell_count] = r[11 + i];
    out->cells_mohm[out->cell_count++] = mohm(r[35 + i]);
  }
  // The high byte holds something else, also without a question.
  out->question = r[55] != 0 && s16(r[4]) == 0 ? (uint8_t)r[57] : 0;
  out->time_s = (((uint32_t)r[1] << 16) | r[0]) / 1000.0;
  out->power_w = (int32_t)(((uint32_t)r[3] << 16) | r[2]) / 100.0;
  out->pack_mohm = mohm(r[51]);
  out->line_mohm = mohm(r[52]);
  for (int i = 27; i < 35; i++) out->balancing |= r[i] != 0 && r[i] != NO_VALUE;
  out->cycles = r[53] == NO_VALUE ? 0 : r[53];
  return true;
}

bool chg_recover(chg_charger_t *c) {
  if (!c->failed) return true;
  c->link.sleep_ms(c->link.ctx, c->timeout_ms);
  c->failed = false;
  chg_info_t info;
  if (chg_info(c, &info) && info.device_id == c->id) return true;
  c->failed = true;
  return false;
}
