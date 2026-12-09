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

/** Service every MQTT connection once, without waiting: connects, CONNECT and CONNACK, sends, acknowledgements,
 *  keep-alive and timeouts, and closes what the program disabled. While the PLC is not running it closes every
 *  connection. `slack_us` is what remains of the current scan cycle; reads beyond the first round stop once it is
 *  spent. */
void mqtt_task(uint32_t slack_us);

#endif

#endif // MQTT_CLIENT_H
