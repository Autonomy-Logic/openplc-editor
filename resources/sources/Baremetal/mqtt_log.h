// SPDX-License-Identifier: GPL-3.0-only
/*
mqtt_log.h - debug output of the bare-metal MQTT client
Copyright (c) 2026 Autonomy®

One line per connection event, written to MQTT_DEBUG_PORT; compiled out unless
MQTT_DEBUG_LOG is 1. No password, key or payload is ever written.
*/

#ifndef MQTT_LOG_H
#define MQTT_LOG_H

#ifndef MQTT_DEBUG_LOG
#define MQTT_DEBUG_LOG 0
#endif

#if MQTT_DEBUG_LOG

#ifndef MQTT_DEBUG_PORT
#define MQTT_DEBUG_PORT Serial
#endif

/** printf-style: formats one line into a fixed buffer, truncating it, and writes it to MQTT_DEBUG_PORT. */
void mqtt_logf(const char* fmt, ...) __attribute__((format(printf, 1, 2)));

#define MQTT_LOG(...) mqtt_logf(__VA_ARGS__)

#else

#define MQTT_LOG(...) do { } while (0)

#endif

#endif // MQTT_LOG_H
