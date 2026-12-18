// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
Ethernet.h for the host harness, mbed flavour (Portenta, Giga): the core's
Ethernet object hands out its mbed NetworkInterface, and outbound connections
go through netsocket/TCPSocket.h, never through EthernetClient.
*/

#ifndef MQTT_BM_MBED_ETHERNET_H
#define MQTT_BM_MBED_ETHERNET_H

#include <Arduino.h>
#include <Client.h>

#include "netsocket/NetworkInterface.h"

/** Link state the core reports. */
enum EthernetLinkStatus
{
    Unknown,
    LinkON,
    LinkOFF
};

/** The interface: up, with a fixed MAC, and the network the sockets open on. */
class EthernetClass
{
public:
    EthernetLinkStatus linkStatus() { return LinkON; }
    NetworkInterface *getNetwork() { return &network_; }
    void MACAddress(uint8_t *mac);
    uint8_t *macAddress(uint8_t *mac)
    {
        MACAddress(mac);
        return mac;
    }
    IPAddress localIP() { return IPAddress(10, 0, 0, 10); }

private:
    NetworkInterface network_;
};

extern EthernetClass Ethernet;

/** The core's client class; outbound connections here use TCPSocket, so it never connects. */
class EthernetClient : public Client
{
public:
    EthernetClient() {}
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
class EthernetServer
{
public:
    explicit EthernetServer(uint16_t) {}
    void begin() {}
    EthernetClient accept() { return EthernetClient(); }
    EthernetClient available() { return EthernetClient(); }
};

#endif
