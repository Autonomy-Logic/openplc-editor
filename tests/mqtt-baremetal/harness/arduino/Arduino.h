// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
Arduino.h for the bare-metal MQTT host harness: the hardware-independent
ArduinoCore-API the simulator also ships (Print, Stream, Client, IPAddress,
String), a clock the harness moves, and one Serial port that the harness
records (or, in the broker run, prints).
*/

#ifndef MQTT_BM_ARDUINO_H
#define MQTT_BM_ARDUINO_H

#include "api/ArduinoAPI.h"

#undef SERIAL
#undef DISPLAY

#ifdef __cplusplus
#include "api/HardwareSerial.h"

using namespace arduino;

/** The board's Serial port: what the firmware writes is kept for the test, or printed in the broker run. */
class HarnessSerial : public arduino::HardwareSerial
{
public:
    void begin(unsigned long baud) override;
    void begin(unsigned long baud, uint16_t config) override;
    void end() override;
    int available(void) override;
    int peek(void) override;
    int read(void) override;
    void flush(void) override;
    size_t write(uint8_t byte) override;
    using arduino::Print::write;
    operator bool() override;
};

extern HarnessSerial Serial;
#endif

#endif
