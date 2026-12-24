// Runs the bridge on a computer, for tests/esp32.test.ts, which plays the charger over stdin and stdout.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "bridge.h"

static uint32_t clock_ms = 1000;
static char line[512];

static bool next_line(void) {
  fflush(stdout);
  if (!fgets(line, sizeof line, stdin)) return false;
  line[strcspn(line, "\n")] = 0;
  return true;
}

static bool send_report(void *ctx, const uint8_t *report) {
  (void)ctx;
  printf("S ");
  for (int i = 0; i < IC_REPORT_SIZE; i++) printf("%02x", report[i]);
  printf("\n");
  return true;
}

static bool receive(void *ctx, uint8_t *report, int timeout_ms) {
  (void)ctx;
  printf("R\n");
  if (!next_line() || line[0] == '-') { clock_ms += (uint32_t)timeout_ms; return false; }
  for (int i = 0; i < IC_REPORT_SIZE; i++) {
    unsigned byte;
    sscanf(line + 2 * i, "%2x", &byte);
    report[i] = (uint8_t)byte;
  }
  return true;
}

static void drain(void *ctx) { (void)ctx; printf("D\n"); }
static uint32_t now(void *ctx) { (void)ctx; return clock_ms; }
static void pause_ms(void *ctx, int ms) { (void)ctx; clock_ms += (uint32_t)ms; }

static void publish(void *ctx, const char *topic, const char *payload, bool retain) {
  (void)ctx;
  printf("P %d %s %s\n", retain, topic, payload);
}

int main(void) {
  static chg_bridge_t bridge;
  chg_bridge_init(&bridge, publish, NULL);
  const chg_link_t link = { send_report, receive, drain, now, pause_ms, NULL };
  for (;;) {
    printf("?\n");
    if (!next_line()) return 0;
    if (!strcmp(line, "attach")) chg_bridge_attach(&bridge, link, 3000);
    else if (!strcmp(line, "detach")) chg_bridge_detach(&bridge);
    else if (!strcmp(line, "poll")) printf("B %d\n", chg_bridge_poll(&bridge));
    else if (!strcmp(line, "memories")) printf("B %d\n", chg_bridge_read_memories(&bridge));
    else if (!strncmp(line, "wait ", 5)) clock_ms += (uint32_t)atoi(line + 5);
  }
}
