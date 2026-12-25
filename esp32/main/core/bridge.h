// What is read from the charger and what is told about it: every message, its topic and when it goes out.
// Plain C with no ESP-IDF calls. Topics are given without the prefix.
#pragma once
#include "charger.h"
#include "model.h"

typedef void (*chg_publish_t)(void *ctx, const char *topic, const char *payload, bool retain);

typedef struct {
  int state;          // what was last told, or -1
  uint32_t since, at; // when the state began, and the last look
  int alert, alert_code;
  bool busy;          // not ready at the last look
} chg_channel_track_t;

typedef struct {
  chg_charger_t charger;
  chg_publish_t publish;
  void *publish_ctx;
  const chg_model_t *model; // NULL for a charger that was not read before
  chg_info_t info;
  bool attached, identified, responding;
  int missed;
  chg_channel_track_t channel[2];
  char json[8192];
} chg_bridge_t;

void chg_bridge_init(chg_bridge_t *b, chg_publish_t publish, void *ctx);
/** Tells that there is no charger, over whatever an earlier run left on the server. */
void chg_bridge_announce(chg_bridge_t *b);
/** A charger was plugged in. */
void chg_bridge_attach(chg_bridge_t *b, chg_link_t link, int timeout_ms);
/** Reads both channels. False when the charger stayed silent too long, so that the USB connection should be reopened. */
bool chg_bridge_poll(chg_bridge_t *b);
/**
 * Reads the charger setup and all memories. It selects each memory in turn, so it only runs while both channels are
 * ready, and it ends when one of them starts. The reason is published when it does not finish.
 */
bool chg_bridge_read_memories(chg_bridge_t *b);
void chg_bridge_detach(chg_bridge_t *b);
/** True when both channels were ready at the last look. */
bool chg_bridge_idle(const chg_bridge_t *b);
