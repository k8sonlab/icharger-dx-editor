#include "config.h"
#include <string.h>
#include "nvs.h"

config_t config;

#define NAMESPACE "bridge"
#define TEXTS(X) X(wifi_ssid, "ssid") X(wifi_password, "wpass") X(mqtt_uri, "uri") X(mqtt_user, "muser") \
  X(mqtt_password, "mpass") X(mqtt_prefix, "prefix") X(mqtt_ca, "ca") X(admin_password, "admin") \
  X(ntp_server, "ntp")

void config_load(void) {
  memset(&config, 0, sizeof config);
  strcpy(config.mqtt_prefix, "icharger");
  strcpy(config.ntp_server, "pool.ntp.org");
  config.poll_seconds = 2;
  nvs_handle_t nvs;
  if (nvs_open(NAMESPACE, NVS_READONLY, &nvs) != ESP_OK) return;
#define LOAD(field, key) { size_t size = sizeof config.field; nvs_get_str(nvs, key, config.field, &size); }
  TEXTS(LOAD)
  uint8_t n;
  if (nvs_get_u8(nvs, "poll", &n) == ESP_OK && n >= 1) config.poll_seconds = n;
  if (nvs_get_u8(nvs, "auto", &n) == ESP_OK) config.auto_read = n;
  nvs_close(nvs);
}

bool config_save(void) {
  nvs_handle_t nvs;
  if (nvs_open(NAMESPACE, NVS_READWRITE, &nvs) != ESP_OK) return false;
  bool ok = true;
#define SAVE(field, key) ok &= nvs_set_str(nvs, key, config.field) == ESP_OK;
  TEXTS(SAVE)
  ok &= nvs_set_u8(nvs, "poll", (uint8_t)config.poll_seconds) == ESP_OK;
  ok &= nvs_set_u8(nvs, "auto", config.auto_read) == ESP_OK;
  ok &= nvs_commit(nvs) == ESP_OK;
  nvs_close(nvs);
  return ok;
}

void config_erase(void) {
  nvs_handle_t nvs;
  if (nvs_open(NAMESPACE, NVS_READWRITE, &nvs) != ESP_OK) return;
  nvs_erase_all(nvs);
  nvs_commit(nvs);
  nvs_close(nvs);
}
