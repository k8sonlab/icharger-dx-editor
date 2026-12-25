#include "bridge.h"
#include <math.h>
#include <string.h>
#include "fields_gen.h"
#include "json.h"

#define BATTERY_TYPE_OFFSET 0x3d
#define NAME_OFFSET 0x02
#define NAME_END 0x28
#define USER_MARKER 0x55aa
#define GIVE_UP_AFTER 5
#define FRESH_MS 5000 // after a longer pause between two looks, anything may have happened
#define STARTING_MS 5000

// The run states of src/core/live.ts, as one value each.
enum { READY, STARTING, CHARGING, DISCHARGING, BALANCING, BUSY, ERROR, QUESTION, STOPPED, FINISHED, NOT_RUNNING, OFFLINE };
static const char *const STATE[] = { "ready", "starting", "charging", "discharging", "balancing", "busy", "error", "question", "stopped", "finished", "not_running", "offline" };
enum { NO_ALERT, ALERT_ERROR, ALERT_QUESTION, ALERT_FINISHED, ALERT_LOST };

static uint32_t now_ms(chg_bridge_t *b) { return b->charger.link.now_ms(b->charger.link.ctx); }

static void publish(chg_bridge_t *b, const char *topic, const json_t *j, bool retain) {
  if (!j->overflow) b->publish(b->publish_ctx, topic, j->buf, retain);
}

static void begin(chg_bridge_t *b, json_t *j) {
  json_start(j, b->json, sizeof b->json);
  json_open(j, NULL, '{');
}

static void event(chg_bridge_t *b, const char *type, const char *message) {
  json_t j;
  begin(b, &j);
  json_str(&j, "type", type);
  if (message) json_str(&j, "message", message);
  json_close(&j, '}');
  publish(b, "events", &j, false);
}

static void charger_topic(chg_bridge_t *b) {
  json_t j;
  begin(b, &j);
  json_bool(&j, "connected", b->attached);
  json_bool(&j, "responding", b->responding);
  if (b->attached && b->identified) {
    char firmware[12];
    snprintf(firmware, sizeof firmware, "%u.%u%u", b->info.firmware / 1000, b->info.firmware % 1000 / 100, b->info.firmware % 100);
    json_str(&j, "model", b->model ? b->model->name : "unknown");
    json_int(&j, "id", b->info.device_id);
    json_str(&j, "firmware", firmware);
    json_bool(&j, "memoriesSupported", b->model && b->info.system_bytes == IC_SYSTEM_BYTES && b->info.memory_bytes == IC_MEMORY_BYTES);
  }
  json_close(&j, '}');
  publish(b, "charger", &j, true);
}

static void state_topic(chg_bridge_t *b, int n, int state) {
  char topic[24];
  snprintf(topic, sizeof topic, "ch/%d/state", n + 1);
  b->publish(b->publish_ctx, topic, STATE[state], true);
}

static const char *question_text(uint8_t number) {
  for (size_t i = 0; i < sizeof IC_QUESTIONS / sizeof *IC_QUESTIONS; i++) {
    if (IC_QUESTIONS[i].value == number) return IC_QUESTIONS[i].label;
  }
  return "Read the question on the charger's screen";
}

/**
 * The message of an error code, worded as errorText() of the website, from the DX8 manual: the high byte is its "Error NO.",
 * so 1280 (0x0500) is number 5. Only that one has been seen. NULL for a number the table does not have.
 */
static const char *error_text(uint16_t code) {
  static const char *const TEXT[] = {
    [2] = "Input over voltage",
    [3] = "Input under voltage",
    [4] = "Output over voltage",
    [5] = "Low battery voltage",
    [6] = "High battery voltage",
    [7] = "Output over current (+)",
    [8] = "Output over current (-)",
    [9] = "Input over current (+)",
    [10] = "Input over current (-)",
    [11] = "Internal temperature too high",
    [12] = "Internal temperature too low",
    [13] = "Connection check error",
    [15] = "Battery polarity reversed",
    [16] = "Internal control error",
    [17] = "Safe time limit exceeded",
    [18] = "Safe capacity limit exceeded",
    [19] = "Safe temperature range exceeded",
    [20] = "Output connection broken",
    [21] = "Balance port connection error",
    [22] = "Low cell voltage on the balance port",
    [23] = "High cell voltage on the balance port",
    [24] = "Balance port sum is lower than the output voltage",
    [25] = "Balance port sum is higher than the output voltage",
    [26] = "Number of cells does not match the setting",
    [27] = "Number of cells setting appears low",
    [28] = "Number of cells setting appears high",
    [29] = "Balance not needed, remove the balance port connection",
    [30] = "Balance required: the balance port is unplugged",
    [31] = "Auto cell count failed: connect a balance lead or set the cells",
    [32] = "AD watchdog error",
  };
  unsigned n = code >> 8;
  return n < sizeof TEXT / sizeof *TEXT ? TEXT[n] : NULL;
}

/** The retained alert of a channel. It is sent again only when its kind or its number changes. */
static void set_alert(chg_bridge_t *b, int n, int alert, int code, const chg_status_t *s) {
  chg_channel_track_t *t = &b->channel[n];
  if (t->alert == alert && t->alert_code == code) return;
  t->alert = alert;
  t->alert_code = code;
  json_t j;
  begin(b, &j);
  json_bool(&j, "active", alert != NO_ALERT);
  if (alert == ALERT_ERROR) {
    json_str(&j, "type", "error");
    json_int(&j, "code", code);
    if (error_text((uint16_t)code)) json_str(&j, "text", error_text((uint16_t)code));
  } else if (alert == ALERT_QUESTION) {
    json_str(&j, "type", "question");
    json_int(&j, "number", code);
    json_str(&j, "text", question_text((uint8_t)code));
  } else if (alert == ALERT_FINISHED) {
    json_str(&j, "type", "finished");
    json_int(&j, "capacity_mAh", s->capacity_mah);
    json_num(&j, "time_s", s->time_s, 0);
  } else if (alert == ALERT_LOST) {
    json_str(&j, "type", "connection_lost");
    json_str(&j, "text", "The charger stopped answering while this channel was in use");
  }
  json_close(&j, '}');
  char topic[24];
  snprintf(topic, sizeof topic, "ch/%d/alert", n + 1);
  publish(b, topic, &j, true);
}

static void state_event(chg_bridge_t *b, int n, int from, int to, const chg_status_t *s) {
  json_t j;
  begin(b, &j);
  json_str(&j, "type", "state");
  json_int(&j, "channel", n + 1);
  json_str(&j, "from", from < 0 ? "unknown" : STATE[from]);
  json_str(&j, "to", STATE[to]);
  json_int(&j, "status", s->run);
  if (to == ERROR) {
    json_int(&j, "error", s->error);
    if (error_text(s->error)) json_str(&j, "text", error_text(s->error));
  }
  if (to == QUESTION) json_int(&j, "question", s->question);
  json_int(&j, "capacity_mAh", s->capacity_mah);
  json_num(&j, "time_s", s->time_s, 0);
  json_close(&j, '}');
  publish(b, "events", &j, false);
}

/** As follow() and stateText() in src/core/live.ts. */
static int next_state(const chg_channel_track_t *t, const chg_status_t *s, uint32_t now) {
  int before = t->state >= 0 && t->state != OFFLINE && now - t->at <= FRESH_MS ? t->state : -1;
  if (s->run == 0 && s->current_a == 0) return READY;
  if (s->run == 40) return FINISHED;
  if (s->run == 17) return BALANCING; // the Balance Only program, told by the owner; with or without a current
  if (s->run == 1 && s->current_a == 0) { // a program is open, but nothing runs
    if (before == CHARGING || before == DISCHARGING || before == BALANCING || before == BUSY || before == ERROR || before == QUESTION || before == STOPPED || before == FINISHED) return STOPPED;
    if (before == READY || (before == STARTING && now - t->since < STARTING_MS)) return STARTING;
    return NOT_RUNNING;
  }
  if (s->current_a > 0) return CHARGING;
  if (s->current_a < 0) return DISCHARGING;
  if (s->run == 41) return ERROR;
  if (s->question) return QUESTION;
  if (s->run == 2 || s->run == 5 || s->run == 11 || s->run == 12 || s->run == 14) return STARTING;
  return s->run == 7 ? CHARGING : s->run == 13 ? DISCHARGING : BUSY;
}

/**
 * The number of the limit that holds the channel back, and its name on the charger. 2, 3 and 4 were read off a screen by
 * the owner; the others follow the order of the table in the DX8 manual, which the owner takes as right.
 */
static void control_values(json_t *j, int state, uint16_t control) {
  static const char *const NAME[] = { NULL, "O.CV", "B.CV", "O.CC", "C.CP", "C.TP", "I.CV", "I.CC", "I.CP", "O.AP", "O.BV", "O.BC", "O.PC" };
  if (control == 0x8000) {
    json_key(j, "control_status");
    json_raw(j, "null");
  } else json_int(j, "control_status", control);
  // The name only means something while a program runs, and 0 is shown as nothing on the screen.
  bool runs = state == CHARGING || state == DISCHARGING || state == BALANCING || state == BUSY;
  if (runs && control > 0 && control < sizeof NAME / sizeof *NAME) json_str(j, "control", NAME[control]);
  else {
    json_key(j, "control");
    json_raw(j, "null");
  }
}

static void live_topic(chg_bridge_t *b, int n, int state, const chg_status_t *s) {
  json_t j;
  begin(b, &j);
  json_str(&j, "state", STATE[state]);
  json_int(&j, "status", s->run);
  json_int(&j, "error", s->run == 41 ? s->error : 0); // the code stays after the error, so only status 41 tells
  json_int(&j, "question", state == QUESTION ? s->question : 0);
  control_values(&j, state, s->control);
  json_num(&j, "current_A", s->current_a, 2);
  json_num(&j, "output_V", s->output_v, 3);
  json_num(&j, "input_V", s->input_v, 3);
  json_num(&j, "power_W", s->power_w, 2);
  json_int(&j, "capacity_mAh", s->capacity_mah);
  json_num(&j, "time_s", s->time_s, 0);
  json_num(&j, "internal_C", s->internal_c, 1);
  json_num(&j, "external_C", s->external_c, 1);
  json_bool(&j, "balancing", s->balancing);
  json_int(&j, "cycles", s->cycles);
  json_num(&j, "pack_mOhm", s->pack_mohm, 1);
  json_num(&j, "line_mOhm", s->line_mohm, 1);
  json_int(&j, "cells", s->cell_count); // as read on the balance port: 0 without one
  json_open(&j, "cells_V", '[');
  for (int i = 0; i < s->cell_count; i++) json_num(&j, NULL, s->cells_mv[i] / 1000.0, 3);
  json_close(&j, ']');
  json_open(&j, "cells_mOhm", '[');
  for (int i = 0; i < s->cell_count; i++) json_num(&j, NULL, s->cells_mohm[i], 1);
  json_close(&j, ']');
  json_close(&j, '}');
  char topic[24];
  snprintf(topic, sizeof topic, "ch/%d/live", n + 1);
  publish(b, topic, &j, false);
}

static void show_channel(chg_bridge_t *b, int n, const chg_status_t *s) {
  chg_channel_track_t *t = &b->channel[n];
  uint32_t now = now_ms(b);
  int from = t->state, state = next_state(t, s, now);
  live_topic(b, n, state, s);
  if (state != from) {
    t->since = now;
    t->state = state;
    state_topic(b, n, state);
    state_event(b, n, from, state, s);
  }
  t->at = now;
  // A program that is over is not in use: unplugging then is the normal thing to do.
  t->busy = state == STARTING || state == CHARGING || state == DISCHARGING || state == BALANCING || state == BUSY || state == QUESTION;
  if (state == ERROR) set_alert(b, n, ALERT_ERROR, s->error, s);
  else if (state == QUESTION) set_alert(b, n, ALERT_QUESTION, s->question, s);
  else if (state == FINISHED) set_alert(b, n, ALERT_FINISHED, 0, s);
  else set_alert(b, n, NO_ALERT, 0, s);
}

/** The channels can no longer be read. One that was in use raises an alert, because silence looks like all is well. */
static void lose_channels(chg_bridge_t *b) {
  for (int n = 0; n < 2; n++) {
    chg_channel_track_t *t = &b->channel[n];
    if (t->busy) set_alert(b, n, ALERT_LOST, 0, NULL);
    else if (t->alert > NO_ALERT && t->alert != ALERT_LOST) set_alert(b, n, NO_ALERT, 0, NULL);
    if (t->state != OFFLINE) {
      t->state = OFFLINE;
      state_topic(b, n, OFFLINE);
    }
  }
}

void chg_bridge_init(chg_bridge_t *b, chg_publish_t publish_fn, void *ctx) {
  memset(b, 0, sizeof *b);
  b->publish = publish_fn;
  b->publish_ctx = ctx;
  for (int n = 0; n < 2; n++) {
    b->channel[n].state = -1;
    b->channel[n].alert = -1;
  }
}

void chg_bridge_announce(chg_bridge_t *b) {
  charger_topic(b);
  lose_channels(b);
}

void chg_bridge_attach(chg_bridge_t *b, chg_link_t link, int timeout_ms) {
  chg_init(&b->charger, link, timeout_ms);
  b->attached = true;
  b->identified = b->responding = false;
  b->model = NULL;
  b->missed = 0;
  event(b, "charger_connected", NULL);
}

void chg_bridge_detach(chg_bridge_t *b) {
  if (!b->attached) return;
  b->attached = b->responding = false;
  lose_channels(b);
  event(b, "charger_disconnected", NULL);
  charger_topic(b);
}

static bool identify(chg_bridge_t *b) {
  if (b->identified) return true;
  if (!chg_info(&b->charger, &b->info)) return false;
  b->identified = b->responding = true;
  for (size_t i = 0; i < sizeof IC_MODELS / sizeof *IC_MODELS; i++) {
    if (IC_MODELS[i].id == b->info.device_id) b->model = &IC_MODELS[i];
  }
  charger_topic(b);
  return true;
}

/** After a request that failed. False when the connection should be reopened. */
static bool trouble(chg_bridge_t *b) {
  if (!b->charger.failed) return true; // it answers, only not as expected
  if (b->responding) {
    b->responding = false;
    event(b, "no_answer", b->charger.error);
    charger_topic(b);
  }
  if (chg_recover(&b->charger)) return true;
  if (++b->missed < GIVE_UP_AFTER) return true;
  lose_channels(b);
  return false;
}

bool chg_bridge_poll(chg_bridge_t *b) {
  if (!b->attached) return true;
  if (b->charger.failed || !identify(b)) return trouble(b);
  for (int n = 0; n < 2; n++) {
    chg_status_t s;
    if (!chg_channel(&b->charger, n + 1, &s)) return trouble(b);
    b->missed = 0;
    if (!b->responding) {
      b->responding = true;
      event(b, "answering_again", NULL);
      charger_topic(b);
    }
    show_channel(b, n, &s);
  }
  return true;
}

bool chg_bridge_idle(const chg_bridge_t *b) {
  return b->attached && b->identified && !b->channel[0].busy && !b->channel[1].busy
    && b->channel[0].state == READY && b->channel[1].state == READY;
}

// ---------- memories and setup ----------

static void values(json_t *j, const char *name, const uint8_t *bytes, const chg_field_t *fields, int count) {
  json_open(j, name, '{');
  for (int i = 0; i < count; i++) {
    const chg_field_t *f = &fields[i];
    uint32_t raw = 0;
    for (int k = f->size - 1; k >= 0; k--) raw = raw << 8 | bytes[f->offset + k];
    double value = f->bit >= 0 ? (raw >> f->bit) & 1 : raw * f->scale;
    const char *label = NULL;
    for (int k = 0; k < f->option_count; k++) {
      if (fabs(f->options[k].value - value) < 1e-9) { label = f->options[k].label; break; }
    }
    if (!label && f->zero_means && value == 0) label = f->zero_means;
    if (label) json_str(j, f->key, label);
    else json_num(j, f->key, value, f->decimals);
  }
  json_close(j, '}');
}

/** The name as the web editor shows it: a lost first letter is guessed back for lithium and Power memories. */
static void memory_name(const uint8_t *m, char out[NAME_END]) {
  int start = m[NAME_OFFSET] == 0 ? NAME_OFFSET + 1 : NAME_OFFSET;
  int len = 0;
  while (start + len < NAME_END && m[start + len]) len++;
  const char *stored = (const char *)m + start;
  char lost = 0;
  if (m[NAME_OFFSET] == 0) {
    static const char *const TAILS[] = { "iPo", "iIo", "iFe", "iHV", "ower" };
    for (int i = 0; i < 5; i++) {
      if (len >= (int)strlen(TAILS[i]) && !memcmp(stored, TAILS[i], strlen(TAILS[i]))) lost = i == 4 ? 'P' : 'L';
    }
  }
  snprintf(out, NAME_END, "%.*s%.*s", lost ? 1 : 0, &lost, len, stored);
}

static const chg_type_t *type_of(const chg_bridge_t *b, const uint8_t *m) {
  return m[BATTERY_TYPE_OFFSET] < b->model->type_count ? &b->model->types[m[BATTERY_TYPE_OFFSET]] : NULL;
}

static void describe(const chg_bridge_t *b, json_t *j, const uint8_t *m, int slot, int position) {
  char name[NAME_END], unknown[16];
  memory_name(m, name);
  const chg_type_t *type = type_of(b, m);
  snprintf(unknown, sizeof unknown, "Type %u", m[BATTERY_TYPE_OFFSET]);
  json_int(j, "slot", slot);
  json_int(j, "position", position);
  json_str(j, "name", name);
  json_str(j, "type", type ? type->name : unknown);
  json_bool(j, "builtIn", (m[0] | m[1] << 8) != USER_MARKER);
}

static void memory_topic(chg_bridge_t *b, int slot, int position, const uint8_t *m) {
  char topic[24];
  snprintf(topic, sizeof topic, "memory/%d", slot);
  if (!m) { // clears the retained message of a slot that is free
    b->publish(b->publish_ctx, topic, "", true);
    return;
  }
  json_t j;
  begin(b, &j);
  describe(b, &j, m, slot, position);
  const chg_type_t *type = type_of(b, m);
  if (type) values(&j, "settings", m, type->fields, type->count);
  json_close(&j, '}');
  publish(b, topic, &j, true);
}

// A request that was not answered is sent again twice at most. Only reads and the memory selection, which do no harm twice.
#define AGAIN(request) ({ \
  bool ok_ = false; \
  for (int left_ = 2; ; left_--) { \
    if ((ok_ = (request)) || !b->charger.failed || !chg_recover(&b->charger) || !left_) break; \
  } \
  ok_; })

/** Looks at both channels now: an older look is not enough to select a memory by. Returns why not, or NULL. */
static const char *not_ready(chg_bridge_t *b) {
  for (int n = 0; n < 2; n++) {
    chg_status_t s;
    if (!AGAIN(chg_channel(&b->charger, n + 1, &s))) return b->charger.error;
    show_channel(b, n, &s);
  }
  return chg_bridge_idle(b) ? NULL : "A channel is in use. Both must be ready";
}

static const char *read_all(chg_bridge_t *b) {
  if (!identify(b)) return b->charger.error;
  if (!b->model) return "This model has not been read before, so only its live values are read";
  if (b->info.system_bytes != IC_SYSTEM_BYTES || b->info.memory_bytes != IC_MEMORY_BYTES) return "This firmware stores its memories in another layout";
  const char *busy = not_ready(b);
  if (busy) return busy;

  uint8_t setup[IC_SYSTEM_BYTES], order[IC_ORDER_BYTES], memory[IC_MEMORY_BYTES];
  if (!AGAIN(chg_read_bytes(&b->charger, IC_SYSTEM_ADDRESS, IC_SYSTEM_BYTES, setup))) return b->charger.error;
  json_t j;
  begin(b, &j);
  values(&j, "settings", setup, b->model->system, b->model->system_count);
  json_close(&j, '}');
  publish(b, "setup", &j, true);

  if (!AGAIN(chg_read_bytes(&b->charger, IC_ORDER_ADDRESS, IC_ORDER_BYTES, order))) return b->charger.error;
  int count = order[0];
  uint64_t used = 0;
  if (count < 1 || count > IC_MAX_MEMORIES) return "The memory list is damaged";
  for (int i = 0; i < count; i++) {
    int slot = order[2 + i];
    if (slot >= IC_MAX_MEMORIES || (used & 1ULL << slot)) return "The memory list is damaged";
    used |= 1ULL << slot;
  }
  uint16_t selected;
  if (!AGAIN(chg_read(&b->charger, IC_FN_HOLDING, IC_SELECT_MEMORY_ADDRESS, 1, &selected))) return b->charger.error;

  // The index is built as the memories come, in its own buffer: b->json is used for the other messages.
  static char index[8192];
  json_t list;
  json_start(&list, index, sizeof index);
  json_open(&list, NULL, '[');
  const char *problem = NULL;
  for (int position = 0; position < count && !problem; position++) {
    int slot = order[2 + position];
    if ((problem = not_ready(b))) break;
    if (!AGAIN(chg_select_memory(&b->charger, slot)) || !AGAIN(chg_read_bytes(&b->charger, IC_MEMORY_ADDRESS, IC_MEMORY_BYTES, memory))) problem = b->charger.error;
    else {
      memory_topic(b, slot, position, memory);
      json_open(&list, NULL, '{');
      describe(b, &list, memory, slot, position);
      json_close(&list, '}');
    }
  }
  // Back to the memory that was selected, also after a problem.
  if (b->charger.failed) chg_recover(&b->charger);
  if (!b->charger.failed && !AGAIN(chg_select_memory(&b->charger, selected)) && !problem) problem = b->charger.error;
  if (problem) return problem;

  for (int slot = 0; slot < IC_MAX_MEMORIES; slot++) {
    if (!(used & 1ULL << slot)) memory_topic(b, slot, 0, NULL);
  }
  json_close(&list, ']');
  publish(b, "memories", &list, true);
  return NULL;
}

bool chg_bridge_read_memories(chg_bridge_t *b) {
  if (!b->attached) {
    event(b, "memories_failed", "No charger is connected");
    return false;
  }
  const char *problem = read_all(b);
  event(b, problem ? "memories_failed" : "memories_read", problem);
  return !problem;
}
