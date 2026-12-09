// SPDX-License-Identifier: GPL-3.0-only
/*
mqtt_client.h - the bare-metal MQTT 3.1.1 client behind openplc_mqtt.h
Copyright (c) 2026 Autonomy®

mqtt_task() does the network work over bm_stream without waiting. Fixed memory
sized by mqtt_config.h; compiled out while MQTT_ENABLED is 0.
*/

#ifndef MQTT_CLIENT_H
#define MQTT_CLIENT_H

#include <stdint.h>

#include "mqtt_config.h"

#if MQTT_ENABLED

/** Incoming MQTT packets one connection handles per mqtt_task() pass at most, from one bounded read. */
#define MQTT_RX_PACKETS_PER_PASS 1

/** Bytes of incoming packets buffered per connection: one largest accepted PUBLISH (fixed header, topic length
 *  field, topic, packet identifier and payload). A larger PUBLISH is dropped as it streams in. */
#define MQTT_IN_BUFFER_BYTES (5 + 2 + MQTT_STRING_LEN + 2 + MQTT_MAX_PAYLOAD)

/** Service every MQTT connection once, without waiting: connects, CONNECT and CONNACK, subscriptions and their
 *  restore, sends, acknowledgements, keep-alive, timeouts and the reconnection backoff, and closes what the program
 *  disabled. While the PLC is not running it closes every connection. `slack_us` is what remains of the current
 *  scan cycle; the pass is bounded by MQTT_RX_PACKETS_PER_PASS instead, so it is not consumed. */
void mqtt_task(uint32_t slack_us);

#endif

#endif // MQTT_CLIENT_H
