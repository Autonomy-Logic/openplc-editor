// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/* The computer's clock and stdout as the board's millis(), micros(), delay() and Serial, for the broker run. */

#include <stdio.h>
#include <time.h>

#include "Arduino.h"

namespace {

/** Microseconds of the monotonic clock. */
uint64_t monotonic_us()
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000u + (uint64_t)ts.tv_nsec / 1000u;
}

}

extern "C" unsigned long millis(void)
{
    return (unsigned long)(monotonic_us() / 1000u);
}

extern "C" unsigned long micros(void)
{
    return (unsigned long)monotonic_us();
}

extern "C" void delay(unsigned long ms)
{
    struct timespec ts = {(time_t)(ms / 1000u), (long)(ms % 1000u) * 1000000L};
    nanosleep(&ts, nullptr);
}

extern "C" void delayMicroseconds(unsigned int us)
{
    struct timespec ts = {0, (long)us * 1000L};
    nanosleep(&ts, nullptr);
}

extern "C" void yield(void)
{
}

HarnessSerial Serial;

void HarnessSerial::begin(unsigned long)
{
}

void HarnessSerial::begin(unsigned long, uint16_t)
{
}

void HarnessSerial::end()
{
}

int HarnessSerial::available(void)
{
    return 0;
}

int HarnessSerial::peek(void)
{
    return -1;
}

int HarnessSerial::read(void)
{
    return -1;
}

void HarnessSerial::flush(void)
{
    fflush(stdout);
}

size_t HarnessSerial::write(uint8_t byte)
{
    return fputc(byte, stdout) == EOF ? 0 : 1;
}

HarnessSerial::operator bool()
{
    return true;
}
