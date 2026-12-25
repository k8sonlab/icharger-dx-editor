#include "web.h"
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_http_server.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "mbedtls/base64.h"
#include "app.h"
#include "config.h"
#include "mqtt_link.h"
#include "wifi.h"

#define BODY_MAX 16384

/** Without an admin password yet, the page is open: there is nothing to protect. */
static bool allowed(httpd_req_t *req) {
  if (!config.admin_password[0]) return true;
  char given[200] = "", expected[200], plain[80];
  httpd_req_get_hdr_value_str(req, "Authorization", given, sizeof given);
  int n = snprintf(plain, sizeof plain, "admin:%s", config.admin_password);
  strcpy(expected, "Basic ");
  size_t length = 0;
  mbedtls_base64_encode((unsigned char *)expected + 6, sizeof expected - 6, &length, (const unsigned char *)plain, (size_t)n);
  if (!strcmp(given, expected)) return true;
  vTaskDelay(pdMS_TO_TICKS(500)); // slows down guessing
  httpd_resp_set_status(req, "401 Unauthorized");
  httpd_resp_set_hdr(req, "WWW-Authenticate", "Basic realm=\"iCharger bridge\"");
  httpd_resp_sendstr(req, "Sign in as admin");
  return false;
}

/** A browser sends a signed-in password with a form from any site, so a form from elsewhere is refused. */
static bool same_site(httpd_req_t *req) {
  char origin[96] = "", host[80] = "";
  if (httpd_req_get_hdr_value_str(req, "Origin", origin, sizeof origin) == ESP_ERR_NOT_FOUND) return true;
  httpd_req_get_hdr_value_str(req, "Host", host, sizeof host);
  if (!strncmp(origin, "http://", 7) && !strcmp(origin + 7, host)) return true;
  httpd_resp_send_err(req, HTTPD_403_FORBIDDEN, "Sent from another site");
  return false;
}

static void chunk(httpd_req_t *req, const char *text) { httpd_resp_sendstr_chunk(req, text); }

/** Text that may hold anything, for use in HTML. */
static void escaped(httpd_req_t *req, const char *s) {
  for (; *s; s++) {
    if (*s == '&') chunk(req, "&amp;");
    else if (*s == '<') chunk(req, "&lt;");
    else if (*s == '>') chunk(req, "&gt;");
    else if (*s == '"') chunk(req, "&quot;");
    else httpd_resp_send_chunk(req, s, 1);
  }
}

static void input(httpd_req_t *req, const char *label, const char *name, const char *type, const char *value, const char *hint) {
  chunk(req, "<label>");
  chunk(req, label);
  chunk(req, "<input name=\"");
  chunk(req, name);
  chunk(req, "\" type=\"");
  chunk(req, type);
  chunk(req, "\" value=\"");
  escaped(req, value);
  chunk(req, "\" placeholder=\"");
  chunk(req, hint);
  chunk(req, "\"></label>");
}

static esp_err_t page(httpd_req_t *req) {
  if (!allowed(req)) return ESP_OK;
  httpd_resp_set_type(req, "text/html; charset=utf-8");
  chunk(req, "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\"><title>iCharger bridge</title>"
    "<style>body{font:16px system-ui;max-width:32em;margin:1em auto;padding:0 1em}label{display:block;margin:.6em 0}"
    "input:not([type=checkbox]),textarea{display:block;width:100%;box-sizing:border-box;padding:.4em;font:inherit}button{padding:.5em 1em;font:inherit}</style>"
    "<h1>iCharger bridge</h1><p>Wi-Fi: ");
  chunk(req, wifi_connected() ? "connected" : "not connected");
  chunk(req, "<br>MQTT: ");
  chunk(req, mqtt_connected() ? "connected" : "not connected");
  chunk(req, "<br>Charger: ");
  escaped(req, app_charger_text());
  chunk(req, "</p><form method=post action=/read><button>Read memories now</button></form>"
    "<p>Both channels must be ready. Leave the charger's screen alone while it reads.</p>"
    "<h2>Settings</h2><form method=post action=/save>");
  input(req, "Wi-Fi name (2.4 GHz)", "ssid", "text", config.wifi_ssid, "");
  input(req, "Wi-Fi password", "wpass", "password", "", config.wifi_password[0] ? "unchanged" : "");
  input(req, "MQTT server", "uri", "text", config.mqtt_uri, "mqtt://192.168.1.10:1883 or mqtts://host:8883");
  input(req, "MQTT user", "muser", "text", config.mqtt_user, "");
  input(req, "MQTT password", "mpass", "password", "", config.mqtt_password[0] ? "unchanged" : "");
  input(req, "Topic prefix", "prefix", "text", config.mqtt_prefix, "icharger");
  input(req, "Time server (NTP), name or address", "ntp", "text", config.ntp_server, "pool.ntp.org");
  chunk(req, "<label>CA certificate, only for a server with a private one (PEM)<textarea name=ca rows=4>");
  escaped(req, config.mqtt_ca);
  chunk(req, "</textarea></label>");
  char seconds[8];
  snprintf(seconds, sizeof seconds, "%d", config.poll_seconds);
  input(req, "Seconds between live values", "poll", "number", seconds, "2");
  chunk(req, "<label><input type=checkbox name=auto value=1");
  if (config.auto_read) chunk(req, " checked");
  chunk(req, "> Also read the memories when a charger is plugged in and idle</label>");
  input(req, "Password for this page (user: admin, 8 characters or more)", "admin", "password", "", config.admin_password[0] ? "unchanged" : "required");
  chunk(req, "<button>Save and restart</button></form>");
  return httpd_resp_sendstr_chunk(req, NULL);
}

static void decode(char *s) {
  char *to = s;
  for (; *s; s++) {
    if (*s == '+') *to++ = ' ';
    else if (*s == '%' && isxdigit((unsigned char)s[1]) && isxdigit((unsigned char)s[2])) {
      const char hex[3] = { s[1], s[2], 0 };
      *to++ = (char)strtol(hex, NULL, 16);
      s += 2;
    } else *to++ = *s;
  }
  *to = 0;
}

/** The decoded value of one form field. False when it is missing or too long for `out`. */
static bool form_value(const char *body, const char *name, char *out, size_t size) {
  size_t n = strlen(name);
  for (const char *at = body; at; at = strchr(at, '&'), at = at ? at + 1 : NULL) {
    if (strncmp(at, name, n) || at[n] != '=') continue;
    size_t length = strcspn(at + n + 1, "&");
    char *value = strndup(at + n + 1, length);
    if (!value) return false;
    decode(value);
    bool fits = strlen(value) < size;
    if (fits) strcpy(out, value);
    free(value);
    return fits;
  }
  return false;
}

static esp_err_t refuse(httpd_req_t *req, const char *why) {
  httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, why);
  return ESP_OK;
}

static esp_err_t save(httpd_req_t *req) {
  if (!allowed(req) || !same_site(req)) return ESP_OK;
  if (req->content_len >= BODY_MAX) return refuse(req, "Too long");
  char *body = malloc(req->content_len + 1);
  config_t *next = malloc(sizeof *next);
  if (!body || !next) {
    free(body);
    free(next);
    return ESP_FAIL;
  }
  for (size_t got = 0; got < req->content_len;) {
    int n = httpd_req_recv(req, body + got, req->content_len - got);
    if (n <= 0) {
      free(body);
      free(next);
      return ESP_FAIL;
    }
    got += (size_t)n;
  }
  body[req->content_len] = 0;
  *next = config;
  const char *problem = NULL;
  char secret[65], number[8];
#define TEXT(name, field) if (!form_value(body, name, next->field, sizeof next->field)) problem = "A value is missing or too long";
#define SECRET(name, field) if (!form_value(body, name, secret, sizeof secret)) problem = "A password is too long"; else if (secret[0]) strcpy(next->field, secret);
  TEXT("ssid", wifi_ssid)
  TEXT("uri", mqtt_uri)
  TEXT("muser", mqtt_user)
  TEXT("prefix", mqtt_prefix)
  TEXT("ntp", ntp_server)
  TEXT("ca", mqtt_ca)
  SECRET("wpass", wifi_password)
  SECRET("mpass", mqtt_password)
  SECRET("admin", admin_password)
  // A password is not carried over to another network, or kept without a user.
  form_value(body, "wpass", secret, sizeof secret);
  if (!secret[0] && strcmp(next->wifi_ssid, config.wifi_ssid)) next->wifi_password[0] = 0;
  if (!next->mqtt_user[0]) next->mqtt_password[0] = 0;
  next->poll_seconds = form_value(body, "poll", number, sizeof number) ? atoi(number) : 0;
  next->auto_read = form_value(body, "auto", number, sizeof number);
  size_t prefix = strlen(next->mqtt_prefix);
  if (!next->ntp_server[0]) strcpy(next->ntp_server, "pool.ntp.org");
  if (!problem && !next->wifi_ssid[0]) problem = "Give the Wi-Fi name";
  if (!problem && strncmp(next->mqtt_uri, "mqtt://", 7) && strncmp(next->mqtt_uri, "mqtts://", 8)) problem = "The server starts with mqtt:// or mqtts://";
  if (!problem && (!prefix || next->mqtt_prefix[prefix - 1] == '/' || strpbrk(next->mqtt_prefix, "+#"))) problem = "The prefix may not be empty, end in / or hold + or #";
  if (!problem && (next->poll_seconds < 1 || next->poll_seconds > 60)) problem = "Seconds: 1 to 60";
  if (!problem && strlen(next->admin_password) < 8) problem = "The page password needs 8 characters or more";
  if (!problem) {
    config = *next;
    if (!config_save()) problem = "Could not store the settings";
  }
  free(body);
  free(next);
  if (problem) return refuse(req, problem);
  httpd_resp_sendstr(req, "Saved. The bridge restarts now.");
  vTaskDelay(pdMS_TO_TICKS(1000));
  esp_restart();
  return ESP_OK;
}

static esp_err_t read_memories(httpd_req_t *req) {
  if (!allowed(req) || !same_site(req)) return ESP_OK;
  app_read_memories();
  httpd_resp_set_status(req, "303 See Other");
  httpd_resp_set_hdr(req, "Location", "/");
  return httpd_resp_send(req, NULL, 0);
}

void web_start(void) {
  httpd_config_t c = HTTPD_DEFAULT_CONFIG();
  c.stack_size = 8192;
  c.lru_purge_enable = true;
  httpd_handle_t server;
  ESP_ERROR_CHECK(httpd_start(&server, &c));
  const httpd_uri_t routes[] = {
    { .uri = "/", .method = HTTP_GET, .handler = page },
    { .uri = "/save", .method = HTTP_POST, .handler = save },
    { .uri = "/read", .method = HTTP_POST, .handler = read_memories },
  };
  for (int i = 0; i < 3; i++) ESP_ERROR_CHECK(httpd_register_uri_handler(server, &routes[i]));
}
