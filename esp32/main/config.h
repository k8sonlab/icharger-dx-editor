// What the person sets on the setup page, kept in flash.
#pragma once
#include <stdbool.h>

typedef struct {
  char wifi_ssid[33], wifi_password[65];
  char mqtt_uri[129], mqtt_user[65], mqtt_password[65];
  char mqtt_prefix[65];
  char ntp_server[65];      // where the clock is set from
  char mqtt_ca[4000];       // PEM of a private certificate authority, or empty for the public ones
  char admin_password[65];  // for the setup page
  int poll_seconds;
  bool auto_read;           // read the memories when a charger is plugged in and idle
} config_t;

extern config_t config;

void config_load(void);
bool config_save(void);
void config_erase(void);
