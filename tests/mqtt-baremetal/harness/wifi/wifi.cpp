// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®

#include "WiFi.h"

#include <string.h>

WiFiClass WiFi;

uint8_t *WiFiClass::macAddress(uint8_t *mac)
{
    const uint8_t fixed[6] = {0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x03};
    memcpy(mac, fixed, sizeof fixed);
    return mac;
}
