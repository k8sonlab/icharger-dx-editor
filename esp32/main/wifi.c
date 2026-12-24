#include "wifi.h"
#include <stdio.h>
#include <string.h>
#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "config.h"

static const char *TAG = "wifi";
static volatile bool connected, own_network;
static char address[16];
static esp_timer_handle_t retry, give_up;

static void set_mode(bool setup_network) {
  own_network = setup_network;
  ESP_ERROR_CHECK(esp_wifi_set_mode(setup_network ? (config.wifi_ssid[0] ? WIFI_MODE_APSTA : WIFI_MODE_AP) : WIFI_MODE_STA));
  if (!setup_network) return;
  wifi_config_t ap = { .ap = { .password = SETUP_PASSWORD, .max_connection = 2, .authmode = WIFI_AUTH_WPA2_PSK } };
  uint8_t mac[6];
  esp_read_mac(mac, ESP_MAC_WIFI_SOFTAP);
  ap.ap.ssid_len = (uint8_t)snprintf((char *)ap.ap.ssid, sizeof ap.ap.ssid, "icharger-bridge-%02x%02x", mac[4], mac[5]);
  ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_AP, &ap));
  ESP_LOGI(TAG, "Setup network %s, page at http://192.168.4.1", (char *)ap.ap.ssid);
}

static void connect(void *unused) { esp_wifi_connect(); }
static void fall_back(void *unused) { if (!connected) set_mode(true); }

static void on_event(void *unused, esp_event_base_t base, int32_t id, void *data) {
  if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
    esp_wifi_connect();
  } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
    if (connected) esp_timer_start_once(give_up, 60 * 1000000ULL);
    connected = false;
    // Trying often would disturb whoever is on the setup network.
    esp_timer_stop(retry);
    esp_timer_start_once(retry, (own_network ? 30 : 3) * 1000000ULL);
  } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
    snprintf(address, sizeof address, IPSTR, IP2STR(&((ip_event_got_ip_t *)data)->ip_info.ip));
    connected = true;
    esp_timer_stop(give_up);
    if (own_network) set_mode(false);
    ESP_LOGI(TAG, "Connected, setup page at http://%s", address);
  }
}

void wifi_start(void) {
  ESP_ERROR_CHECK(esp_netif_init());
  ESP_ERROR_CHECK(esp_event_loop_create_default());
  esp_netif_create_default_wifi_sta();
  esp_netif_create_default_wifi_ap();
  wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
  ESP_ERROR_CHECK(esp_wifi_init(&init));
  ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
  ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL));
  ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL));
  const esp_timer_create_args_t a = { .callback = connect, .name = "retry" }, b = { .callback = fall_back, .name = "give_up" };
  ESP_ERROR_CHECK(esp_timer_create(&a, &retry));
  ESP_ERROR_CHECK(esp_timer_create(&b, &give_up));

  set_mode(!config.wifi_ssid[0]);
  if (config.wifi_ssid[0]) {
    wifi_config_t sta = { 0 };
    // A 32-character name fills the field without a zero at its end.
    memcpy(sta.sta.ssid, config.wifi_ssid, strnlen(config.wifi_ssid, sizeof sta.sta.ssid));
    memcpy(sta.sta.password, config.wifi_password, strnlen(config.wifi_password, sizeof sta.sta.password));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &sta));
    esp_timer_start_once(give_up, 60 * 1000000ULL);
  }
  ESP_ERROR_CHECK(esp_wifi_start());
}

bool wifi_connected(void) { return connected; }

void wifi_status(char *ip, size_t size, int *rssi) {
  wifi_ap_record_t ap;
  *rssi = connected && esp_wifi_sta_get_ap_info(&ap) == ESP_OK ? ap.rssi : 0;
  snprintf(ip, size, "%s", connected ? address : "");
}
