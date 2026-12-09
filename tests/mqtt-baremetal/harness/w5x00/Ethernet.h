// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
Ethernet.h for the host harness, W5x00 flavour: the public shape of Arduino
Ethernet 2.0 that baremetal_net names (link state, MAC, the client and server
classes and EthernetServer::server_port). The sockets themselves are the fake
chip behind utility/w5100.h; the client class here never connects.
*/

#ifndef ethernet_h_
#define ethernet_h_

#include <Arduino.h>
#include <Client.h>
#include <SPI.h>

#define MAX_SOCK_NUM 4

/** Link state the library reports. */
enum EthernetLinkStatus
{
    Unknown,
    LinkON,
    LinkOFF
};

/** Chip the library found. */
enum EthernetHardwareStatus
{
    EthernetNoHardware,
    EthernetW5100,
    EthernetW5200,
    EthernetW5500
};

/** The interface: a W5100 with its link up and a fixed MAC. */
class EthernetClass
{
public:
    static EthernetLinkStatus linkStatus() { return LinkON; }
    static EthernetHardwareStatus hardwareStatus() { return EthernetW5100; }
    static void MACAddress(uint8_t *mac);
    static IPAddress localIP() { return IPAddress(10, 0, 0, 10); }
};

extern EthernetClass Ethernet;

/** The library's client class; in the harness it holds no socket and never connects. */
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
    void setConnectionTimeout(uint16_t) {}
    using Print::write;
};

/** A listening socket; `server_port[s]` is the port socket `s` listens on for the library, 0 when none. */
class EthernetServer : public Server
{
public:
    explicit EthernetServer(uint16_t) {}
    void begin() override {}
    EthernetClient accept() { return EthernetClient(); }
    EthernetClient available() { return EthernetClient(); }
    size_t write(uint8_t) override { return 0; }
    size_t write(const uint8_t *, size_t) override { return 0; }
    using Print::write;

    static uint16_t server_port[MAX_SOCK_NUM];
};

#endif
