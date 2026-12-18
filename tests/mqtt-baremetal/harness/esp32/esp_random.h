// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
esp_random.h for the host harness: the ESP32 hardware random number generator
the TLS worker seeds each task's CTR-DRBG from, as a deterministic generator
any thread may draw from.
*/

#ifndef MQTT_BM_ESP_RANDOM_H
#define MQTT_BM_ESP_RANDOM_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/** One 32-bit word from the generator. */
uint32_t esp_random(void);

/** Fills `len` bytes of `buf` from the generator. */
void esp_fill_random(void *buf, size_t len);

#ifdef __cplusplus
}
#endif

#endif
