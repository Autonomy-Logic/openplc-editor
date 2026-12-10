// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
bm_tls.h - MQTT over TLS on a dual-core ESP32

One TLS transport per MQTT connection, over its own TCP connection. The
handshake runs on the TLS worker (bm_tls_worker.h), one at a time; records are
read and written on the loop. The broker is verified against the project
certificate the program names (project_certs.h), by its IPv4 address as an IP
subjectAltName and by the notAfter of every chain certificate against
PROJECT_CERTS_TIME_FLOOR. Compiled only while MQTT_TLS_ENABLED is 1.
*/

#ifndef BM_TLS_H
#define BM_TLS_H

#include "mqtt_config.h"

#if MQTT_ENABLED && MQTT_TLS_ENABLED

#if defined(ARDUINO_ARCH_ESP32) && !defined(HOST)
#include <sdkconfig.h>
#endif

#if !defined(ARDUINO_ARCH_ESP32)
#error "bm_tls: MQTT over TLS runs only on ESP32 boards; build this board without TLS"
#elif defined(CONFIG_FREERTOS_UNICORE)
#error "bm_tls: MQTT over TLS needs a dual-core ESP32; a single-core ESP32 builds without TLS"
#else
#define BM_TLS_ENABLED 1
#endif

#endif

#ifndef BM_TLS_ENABLED
#define BM_TLS_ENABLED 0
#endif

#if BM_TLS_ENABLED

#include <stddef.h>
#include <stdint.h>

#include "bm_stream.h"
#include "openplc_mqtt.h"

namespace bm_tls {

/**
 * Makes the project certificate named `name` (`len` bytes) the trust anchor of TLS connection `index`, 0 to
 * MQTT_MAX_CONNECTIONS - 1: CERT_NAME_UNKNOWN when the list holds no such name, CERT_INVALID when mbedTLS cannot parse
 * it, OK otherwise. Sends nothing.
 */
openplc_mqtt_err select_ca(uint8_t index, const char* name, size_t len);

/** The TLS transport of MQTT connection `index`, 0 to MQTT_MAX_CONNECTIONS - 1. */
bm_stream::Transport& transport(uint8_t index);

/** Closes, without waiting, the TLS connections closed during a handshake once the worker gave them back; once per pass. */
void service();

/** Handshakes completed since the start or the last reset_counts(). */
uint32_t handshakes_completed();

/** Most handshakes in progress at once since the start or the last reset_counts(). */
uint32_t max_handshakes_in_progress();

/** Starts the two counts over. */
void reset_counts();

}

#endif

#endif
