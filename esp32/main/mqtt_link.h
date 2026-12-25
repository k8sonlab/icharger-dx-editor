// The connection to the MQTT server. Topics are given without the prefix.
#pragma once
#include <stdbool.h>

void mqtt_start(void);
bool mqtt_connected(void);
/** Retained messages are kept and sent again after a reconnect; events that find no connection are kept for it too. */
void mqtt_send(void *unused, const char *topic, const char *payload, bool retain);
/** Sends what waited for a connection. Called from the same task as mqtt_send(). */
void mqtt_catch_up(void);
