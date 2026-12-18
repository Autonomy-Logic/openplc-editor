// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/* SPI.h for the host harness: the bus the fake Ethernet chips sit on, with nothing on it. */

#ifndef MQTT_BM_SPI_H
#define MQTT_BM_SPI_H

#include <Arduino.h>

#define SPI_MODE0 0x00

/** Bus settings of one transaction; the fake bus ignores them. */
class SPISettings
{
public:
    SPISettings() {}
    SPISettings(uint32_t, BitOrder, uint8_t) {}
};

/** The SPI bus; every call returns at once. */
class SPIClass
{
public:
    void begin() {}
    void end() {}
    void beginTransaction(SPISettings) {}
    void endTransaction() {}
    uint8_t transfer(uint8_t data) { return data; }
};

extern SPIClass SPI;

#endif
