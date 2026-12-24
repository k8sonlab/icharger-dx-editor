// The shape of the generated tables in fields_gen.h.
#pragma once
#include <stddef.h>
#include <stdint.h>

typedef struct { double value; const char *label; } chg_option_t;

typedef struct {
  const char *key;
  uint16_t offset; // in the memory, or in the setup block
  uint8_t size;    // 1, 2 or 4 bytes, low byte first
  int8_t bit;      // -1, or the one bit that holds an on/off setting
  double scale;    // value = raw * scale
  uint8_t decimals;
  const char *zero_means;
  const chg_option_t *options;
  uint8_t option_count;
} chg_field_t;

typedef struct { const char *name; const chg_field_t *fields; uint8_t count; } chg_type_t;

typedef struct {
  uint16_t id; // register 0
  const char *name;
  const chg_type_t *types; // by the battery type byte
  uint8_t type_count;
  const chg_field_t *system;
  uint8_t system_count;
} chg_model_t;
