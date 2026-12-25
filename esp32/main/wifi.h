// Joins the configured network. Without one, or when it cannot be joined, the bridge opens its own for the setup page.
#pragma once
#include <stdbool.h>
#include <stddef.h>

#define SETUP_PASSWORD "icharger-setup" // of the bridge's own network

void wifi_start(void);
bool wifi_connected(void);
/** The address and signal on the configured network; empty and 0 when not connected. */
void wifi_status(char *ip, size_t size, int *rssi);
