// iCharger bridge: reads a charger over USB and publishes what it reads to MQTT. See esp32/README.md.
#include <stdio.h>
#include "driver/gpio.h"
#include "esp_app_desc.h"
#include "esp_log.h"
#include "esp_netif_sntp.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nvs_flash.h"
#include "app.h"
#include "bridge.h"
#include "config.h"
#include "mqtt_link.h"
#include "usb_link.h"
#include "web.h"
#include "wifi.h"

#define BOOT_BUTTON GPIO_NUM_0
#define CHARGER_TIMEOUT_MS 3000
#define ABOUT_EVERY_S 30

static TaskHandle_t bridge_task_handle;
static volatile bool read_wanted;
static char charger_text[48] = "none";

void app_read_memories(void) {
  read_wanted = true;
  xTaskNotifyGive(bridge_task_handle);
}

const char *app_charger_text(void) { return charger_text; }

static void about(void) {
  char ip[16], json[256];
  int rssi;
  wifi_status(ip, sizeof ip, &rssi);
  snprintf(json, sizeof json, "{\"version\":\"%s\",\"ip\":\"%s\",\"rssi\":%d,\"uptime_s\":%lld,\"free_heap\":%lu,\"restart_reason\":%d}",
    esp_app_get_description()->version, ip, rssi, (long long)(esp_timer_get_time() / 1000000), (unsigned long)esp_get_free_heap_size(), (int)esp_reset_reason());
  mqtt_send(NULL, "bridge", json, true);
}

/** The only task that talks to the charger and to MQTT. */
static void bridge_task(void *unused) {
  static chg_bridge_t bridge;
  chg_bridge_init(&bridge, mqtt_send, NULL);
  chg_bridge_announce(&bridge);
  bool open = false, auto_pending = false;
  int64_t told = 0;
  for (;;) {
    chg_link_t link;
    if (open && usb_link_gone()) {
      usb_link_close();
      chg_bridge_detach(&bridge);
      open = false;
    }
    if (!open && usb_link_open(&link)) {
      open = true;
      auto_pending = config.auto_read;
      chg_bridge_attach(&bridge, link, CHARGER_TIMEOUT_MS);
    }
    if (read_wanted) {
      read_wanted = false;
      auto_pending = false;
      chg_bridge_read_memories(&bridge);
    } else if (open && !chg_bridge_poll(&bridge)) {
      // Silent for too long: open the connection again.
      usb_link_close();
      chg_bridge_detach(&bridge);
      open = false;
      vTaskDelay(pdMS_TO_TICKS(3000));
    }
    if (open && auto_pending && chg_bridge_idle(&bridge)) {
      auto_pending = false;
      chg_bridge_read_memories(&bridge);
    }
    snprintf(charger_text, sizeof charger_text, "%s", !open ? "none" : !bridge.responding ? "not answering" : bridge.model ? bridge.model->name : "unknown model");
    if (!told || esp_timer_get_time() - told > ABOUT_EVERY_S * 1000000LL) {
      told = esp_timer_get_time();
      about();
    }
    mqtt_catch_up();
    ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(config.poll_seconds * 1000));
  }
}

/** A short press reads the memories; holding it for five seconds erases the settings. */
static void button_task(void *unused) {
  gpio_config_t pin = { .pin_bit_mask = 1ULL << BOOT_BUTTON, .mode = GPIO_MODE_INPUT, .pull_up_en = GPIO_PULLUP_ENABLE };
  ESP_ERROR_CHECK(gpio_config(&pin));
  int held = 0; // in steps of 50 ms
  for (;;) {
    vTaskDelay(pdMS_TO_TICKS(50));
    if (!gpio_get_level(BOOT_BUTTON)) {
      if (++held == 100) {
        config_erase();
        esp_restart();
      }
    } else {
      if (held >= 1 && held < 40) app_read_memories();
      held = 0;
    }
  }
}

void app_main(void) {
  esp_err_t err = nvs_flash_init();
  if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
    ESP_ERROR_CHECK(nvs_flash_erase());
    err = nvs_flash_init();
  }
  ESP_ERROR_CHECK(err);
  config_load();
  wifi_start();
  esp_sntp_config_t sntp = ESP_NETIF_SNTP_DEFAULT_CONFIG(config.ntp_server);
  esp_netif_sntp_init(&sntp);
  mqtt_start();
  usb_start();
  xTaskCreate(bridge_task, "bridge", 10240, NULL, 5, &bridge_task_handle);
  xTaskCreate(button_task, "button", 3072, NULL, 4, NULL);
  web_start();
}
