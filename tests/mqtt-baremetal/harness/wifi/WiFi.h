// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
WiFi.h for the host harness, ESP32 flavour: a station that is always
associated and addressed, and the client and server classes baremetal_net
names. Outbound connections of this target go through lwip/sockets.h, never
through WiFiClient.
*/

#ifndef MQTT_BM_WIFI_H
#define MQTT_BM_WIFI_H

#include <Arduino.h>
#include <Client.h>

/** Station states the core reports. */
typedef enum
{
    WL_IDLE_STATUS = 0,
    WL_NO_SSID_AVAIL = 1,
    WL_SCAN_COMPLETED = 2,
    WL_CONNECTED = 3,
    WL_CONNECT_FAILED = 4,
    WL_CONNECTION_LOST = 5,
    WL_DISCONNECTED = 6
} wl_status_t;

/** The station interface: associated and up. */
class HarnessStation
{
public:
    bool connected() { return true; }
    bool linkUp() { return true; }
};

/** The Wi-Fi interface: connected, with an address and a fixed MAC. */
class WiFiClass
{
public:
    wl_status_t status() { return WL_CONNECTED; }
    IPAddress localIP() { return IPAddress(10, 0, 0, 10); }
    uint8_t *macAddress(uint8_t *mac);
    HarnessStation STA;
};

extern WiFiClass WiFi;

/** The core's client class; outbound connections here use raw sockets, so it never connects. */
class WiFiClient : public Client
{
public:
    WiFiClient() {}
    int connect(IPAddress, uint16_t) override { return 0; }
    int connect(const char *, uint16_t) override { return 0; }
    size_t write(uint8_t) override { return 0; }
    size_t write(const uint8_t *, size_t) override { return 0; }
    int available() override { return 0; }
    int read() override { return -1; }
    int read(uint8_t *, size_t) override { return -1; }
    int peek() override { return -1; }
    void flush() override {}
    void stop() override {}
    uint8_t connected() override { return 0; }
    operator bool() override { return false; }
    using Print::write;
};

/** A listening socket; the harness never connects to the device, so it accepts nothing. */
class WiFiServer
{
public:
    explicit WiFiServer(uint16_t) {}
    void begin() {}
    WiFiClient accept() { return WiFiClient(); }
    WiFiClient available() { return WiFiClient(); }
};

#endif
