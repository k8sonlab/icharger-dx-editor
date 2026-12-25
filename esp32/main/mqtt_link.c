#include "mqtt_link.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include "esp_crt_bundle.h"
#include "esp_log.h"
#include "mqtt_client.h"
#include "config.h"

// All but the event handler runs in the bridge's task, so the lists below need no lock.
#define RETAINED 96 // the memories of a full charger and the rest
#define EVENTS 32   // kept while there is no connection

static const char *TAG = "mqtt";
static esp_mqtt_client_handle_t client;
static volatile bool connected, stale;
static struct { char topic[24]; char *payload; } retained[RETAINED];
static char *waiting[EVENTS];
static int waiting_count;

static void full_topic(char *out, size_t size, const char *topic) { snprintf(out, size, "%s/%s", config.mqtt_prefix, topic); }

static void send_now(const char *topic, const char *payload, int qos, bool retain) {
  char full[96];
  full_topic(full, sizeof full, topic);
  if (esp_mqtt_client_publish(client, full, payload, 0, qos, retain) < 0) ESP_LOGW(TAG, "Could not send %s", full);
}

static void on_event(void *unused, esp_event_base_t base, int32_t id, void *data) {
  if (id == MQTT_EVENT_CONNECTED) {
    connected = true;
    stale = true;
    ESP_LOGI(TAG, "Connected");
  } else if (id == MQTT_EVENT_DISCONNECTED) {
    connected = false;
  }
}

void mqtt_start(void) {
  if (!config.mqtt_uri[0]) return;
  static char will[96];
  full_topic(will, sizeof will, "status");
  esp_mqtt_client_config_t c = {
    .broker.address.uri = config.mqtt_uri,
    .credentials.username = config.mqtt_user[0] ? config.mqtt_user : NULL,
    .credentials.authentication.password = config.mqtt_password[0] ? config.mqtt_password : NULL,
    .session.last_will = { .topic = will, .msg = "offline", .qos = 1, .retain = true },
    .session.keepalive = 30,
  };
  if (config.mqtt_ca[0]) c.broker.verification.certificate = config.mqtt_ca;
  else c.broker.verification.crt_bundle_attach = esp_crt_bundle_attach;
  client = esp_mqtt_client_init(&c);
  if (!client) {
    ESP_LOGE(TAG, "The server address is not usable");
    return;
  }
  esp_mqtt_client_register_event(client, ESP_EVENT_ANY_ID, on_event, NULL);
  esp_mqtt_client_start(client);
}

bool mqtt_connected(void) { return connected; }

/** Events and live values carry the time in milliseconds since 1970, once the clock is set. */
static char *stamped(const char *payload) {
  size_t n = strlen(payload), size = n + 32;
  char *out = malloc(size);
  if (!out) return NULL;
  struct timeval now;
  gettimeofday(&now, NULL);
  if (n > 1 && now.tv_sec > 1700000000) {
    snprintf(out, size, "%.*s,\"time\":%lld}", (int)(n - 1), payload, (long long)now.tv_sec * 1000 + now.tv_usec / 1000);
  }
  else snprintf(out, size, "%s", payload);
  return out;
}

void mqtt_send(void *unused, const char *topic, const char *payload, bool retain) {
  if (!client) return;
  if (retain) {
    int i = 0;
    while (i < RETAINED && retained[i].topic[0] && strcmp(retained[i].topic, topic)) i++;
    if (i < RETAINED) {
      snprintf(retained[i].topic, sizeof retained[i].topic, "%s", topic);
      free(retained[i].payload);
      retained[i].payload = strdup(payload);
    }
    if (connected) send_now(topic, payload, 1, true);
  } else if (!strcmp(topic, "events")) {
    char *event = stamped(payload);
    if (!event) return;
    if (connected) {
      send_now(topic, event, 1, false);
      free(event);
      return;
    }
    if (waiting_count == EVENTS) { // the oldest one goes
      free(waiting[0]);
      memmove(waiting, waiting + 1, (EVENTS - 1) * sizeof *waiting);
      waiting_count--;
    }
    waiting[waiting_count++] = event;
  } else if (connected) { // live values
    char *live = stamped(payload);
    if (live) send_now(topic, live, 0, false);
    free(live);
  }
}

void mqtt_catch_up(void) {
  if (!connected || !stale) return;
  stale = false;
  send_now("status", "online", 1, true);
  for (int i = 0; i < RETAINED && retained[i].topic[0]; i++) {
    if (retained[i].payload) send_now(retained[i].topic, retained[i].payload, 1, true);
  }
  for (int i = 0; i < waiting_count; i++) {
    send_now("events", waiting[i], 1, false);
    free(waiting[i]);
  }
  waiting_count = 0;
}
