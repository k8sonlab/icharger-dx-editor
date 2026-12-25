// A small JSON writer into a fixed buffer. When it does not fit, `overflow` is set.
#pragma once
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>

typedef struct { char *buf; size_t size, len; bool overflow, comma; } json_t;

static inline void json_start(json_t *j, char *buf, size_t size) {
  *j = (json_t){ .buf = buf, .size = size };
  buf[0] = 0;
}

static inline void json_raw(json_t *j, const char *format, ...) {
  va_list args;
  va_start(args, format);
  int n = vsnprintf(j->buf + j->len, j->size - j->len, format, args);
  va_end(args);
  if (n < 0 || (size_t)n >= j->size - j->len) { j->overflow = true; j->len = j->size - 1; }
  else j->len += (size_t)n;
}

static inline void json_string(json_t *j, const char *s) {
  json_raw(j, "\"");
  for (; *s; s++) {
    unsigned char c = (unsigned char)*s;
    if (c == '"' || c == '\\') json_raw(j, "\\%c", c);
    else if (c < 32 || c > 126) json_raw(j, "\\u%04x", c);
    else json_raw(j, "%c", c);
  }
  json_raw(j, "\"");
}

/** The comma and the name before a value. `name` is NULL inside an array. */
static inline void json_key(json_t *j, const char *name) {
  if (j->comma) json_raw(j, ",");
  j->comma = true;
  if (name) { json_string(j, name); json_raw(j, ":"); }
}

static inline void json_open(json_t *j, const char *name, char bracket) { json_key(j, name); json_raw(j, "%c", bracket); j->comma = false; }
static inline void json_close(json_t *j, char bracket) { json_raw(j, "%c", bracket); j->comma = true; }
static inline void json_str(json_t *j, const char *name, const char *v) { json_key(j, name); json_string(j, v); }
static inline void json_int(json_t *j, const char *name, long long v) { json_key(j, name); json_raw(j, "%lld", v); }
static inline void json_num(json_t *j, const char *name, double v, int decimals) { json_key(j, name); json_raw(j, "%.*f", decimals, v); }
static inline void json_bool(json_t *j, const char *name, bool v) { json_key(j, name); json_raw(j, v ? "true" : "false"); }
