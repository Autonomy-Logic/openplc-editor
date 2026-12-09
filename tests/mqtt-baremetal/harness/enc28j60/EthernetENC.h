// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
EthernetENC.h for the host harness: a library client with a blocking connect,
the shape of the CLIENT branch of baremetal_net (ENC28J60 here, and the BR44
Wi-Fi paths behave the same). connect() holds the loop until the peer answers,
for at most the connection timeout set on it; stop() holds for that timeout
too unless it is 0, as Ethernet 2.0.2's graceful close does.
*/

#ifndef MQTT_BM_ETHERNET_ENC_H
#define MQTT_BM_ETHERNET_ENC_H

#include <Arduino.h>
#include <Client.h>

namespace harness {
struct Peer;
}

/** Link state the library reports. */
enum EthernetLinkStatus
{
    Unknown,
    LinkON,
    LinkOFF
};

/** The interface: always up, with a fixed MAC. */
class EthernetClass
{
public:
    EthernetLinkStatus linkStatus() { return LinkON; }
    void MACAddress(uint8_t *mac);
    IPAddress localIP() { return IPAddress(10, 0, 0, 10); }
};

extern EthernetClass Ethernet;

/** One TCP client socket of the library, connected to a scripted peer. */
class EthernetClient : public Client
{
public:
    EthernetClient();

    /** Bound of connect() and of the graceful wait in stop(), in ms; the library's default is 1000. */
    void setConnectionTimeout(uint16_t timeout_ms) { timeout_ms_ = timeout_ms; }

    int connect(IPAddress ip, uint16_t port) override;
    int connect(const char *host, uint16_t port) override;
    size_t write(uint8_t b) override;
    size_t write(const uint8_t *buf, size_t size) override;
    int availableForWrite() override;
    int available() override;
    int read() override;
    int read(uint8_t *buf, size_t size) override;
    int peek() override;
    void flush() override {}
    void stop() override;
    uint8_t connected() override;
    operator bool() override { return peer_ != nullptr; }

    using Print::write;

private:
    harness::Peer *peer_;
    uint16_t timeout_ms_;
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
