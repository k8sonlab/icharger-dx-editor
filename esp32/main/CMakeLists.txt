idf_component_register(
  SRCS "main.c" "config.c" "wifi.c" "mqtt_link.c" "web.c" "usb_link.c" "core/charger.c" "core/bridge.c"
  INCLUDE_DIRS "." "core"
  REQUIRES usb mqtt nvs_flash esp_wifi esp_netif esp_event esp_http_server esp_timer esp_app_format esp_driver_gpio mbedtls lwip)
