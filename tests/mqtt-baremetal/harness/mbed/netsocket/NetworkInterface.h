// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/* netsocket/NetworkInterface.h for the host harness: the nsapi codes and the network a TCPSocket opens on. */

#ifndef MQTT_BM_MBED_NETWORK_INTERFACE_H
#define MQTT_BM_MBED_NETWORK_INTERFACE_H

#include <stdint.h>

typedef int nsapi_error_t;
typedef signed int nsapi_size_or_error_t;
typedef unsigned int nsapi_size_t;

/** nsapi error codes, with mbed OS's values. */
enum nsapi_error
{
    NSAPI_ERROR_OK = 0,
    NSAPI_ERROR_WOULD_BLOCK = -3001,
    NSAPI_ERROR_UNSUPPORTED = -3002,
    NSAPI_ERROR_PARAMETER = -3003,
    NSAPI_ERROR_NO_CONNECTION = -3004,
    NSAPI_ERROR_NO_SOCKET = -3005,
    NSAPI_ERROR_NO_ADDRESS = -3006,
    NSAPI_ERROR_NO_MEMORY = -3007,
    NSAPI_ERROR_DEVICE_ERROR = -3012,
    NSAPI_ERROR_IN_PROGRESS = -3013,
    NSAPI_ERROR_ALREADY = -3014,
    NSAPI_ERROR_IS_CONNECTED = -3015,
    NSAPI_ERROR_CONNECTION_LOST = -3016,
    NSAPI_ERROR_CONNECTION_TIMEOUT = -3017
};

/** IP versions. */
typedef enum nsapi_version
{
    NSAPI_UNSPEC,
    NSAPI_IPv4,
    NSAPI_IPv6
} nsapi_version_t;

/** The network stack a socket opens on. */
class NetworkInterface
{
};

#endif
