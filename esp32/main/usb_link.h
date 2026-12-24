// The charger on the ESP32's USB port, as a HID device. usb_link_open() and usb_link_close() belong to one task.
#pragma once
#include <stdbool.h>
#include "charger.h"

void usb_start(void);
/** Opens a plugged-in charger. False when there is none. */
bool usb_link_open(chg_link_t *link);
/** The open charger was unplugged. */
bool usb_link_gone(void);
void usb_link_close(void);
