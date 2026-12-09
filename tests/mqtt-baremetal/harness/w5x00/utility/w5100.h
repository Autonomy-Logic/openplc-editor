// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
utility/w5100.h for the host harness: the public W5100Class register API of
Arduino Ethernet 2.0, the same names, addresses and accessors, over a fake
W5100 (chip 51, four sockets of 2 KB each way, no offset address mapping, so a
buffer that wraps must be read and written in two parts). The fake chip is in
w5x00.cpp; tests reach it through w5x00_chip.h.
*/

#ifndef W5100_H_INCLUDED
#define W5100_H_INCLUDED

#include <Arduino.h>
#include <SPI.h>

#define SPI_ETHERNET_SETTINGS SPISettings(14000000, MSBFIRST, SPI_MODE0)

#ifndef ethernet_h_
#error "Ethernet.h must be included before w5100.h"
#endif

typedef uint8_t SOCKET;

/** Socket modes. */
class SnMR
{
public:
    static const uint8_t CLOSE = 0x00;
    static const uint8_t TCP = 0x21;
    static const uint8_t UDP = 0x02;
    static const uint8_t IPRAW = 0x03;
    static const uint8_t MACRAW = 0x04;
    static const uint8_t PPPOE = 0x05;
    static const uint8_t ND = 0x20;
    static const uint8_t MULTI = 0x80;
};

/** Socket commands. */
enum SockCMD
{
    Sock_OPEN = 0x01,
    Sock_LISTEN = 0x02,
    Sock_CONNECT = 0x04,
    Sock_DISCON = 0x08,
    Sock_CLOSE = 0x10,
    Sock_SEND = 0x20,
    Sock_SEND_MAC = 0x21,
    Sock_SEND_KEEP = 0x22,
    Sock_RECV = 0x40
};

/** Socket interrupt bits. */
class SnIR
{
public:
    static const uint8_t SEND_OK = 0x10;
    static const uint8_t TIMEOUT = 0x08;
    static const uint8_t RECV = 0x04;
    static const uint8_t DISCON = 0x02;
    static const uint8_t CON = 0x01;
};

/** Socket states. */
class SnSR
{
public:
    static const uint8_t CLOSED = 0x00;
    static const uint8_t INIT = 0x13;
    static const uint8_t LISTEN = 0x14;
    static const uint8_t SYNSENT = 0x15;
    static const uint8_t SYNRECV = 0x16;
    static const uint8_t ESTABLISHED = 0x17;
    static const uint8_t FIN_WAIT = 0x18;
    static const uint8_t CLOSING = 0x1A;
    static const uint8_t TIME_WAIT = 0x1B;
    static const uint8_t CLOSE_WAIT = 0x1C;
    static const uint8_t LAST_ACK = 0x1D;
    static const uint8_t UDP = 0x22;
    static const uint8_t IPRAW = 0x32;
    static const uint8_t MACRAW = 0x42;
    static const uint8_t PPPOE = 0x5F;
};

/** IP protocol numbers. */
class IPPROTO
{
public:
    static const uint8_t IP = 0;
    static const uint8_t ICMP = 1;
    static const uint8_t IGMP = 2;
    static const uint8_t GGP = 3;
    static const uint8_t TCP = 6;
    static const uint8_t PUP = 12;
    static const uint8_t UDP = 17;
    static const uint8_t IDP = 22;
    static const uint8_t ND = 77;
    static const uint8_t RAW = 255;
};

/** PHY link state. */
enum W5100Linkstatus
{
    UNKNOWN,
    LINK_ON,
    LINK_OFF
};

/** The chip's register API, as Arduino Ethernet 2.0 declares it. */
class W5100Class
{
public:
    static uint8_t init(void);

    inline void setGatewayIp(const uint8_t *addr) { writeGAR(addr); }
    inline void getGatewayIp(uint8_t *addr) { readGAR(addr); }
    inline void setSubnetMask(const uint8_t *addr) { writeSUBR(addr); }
    inline void getSubnetMask(uint8_t *addr) { readSUBR(addr); }
    inline void setMACAddress(const uint8_t *addr) { writeSHAR(addr); }
    inline void getMACAddress(uint8_t *addr) { readSHAR(addr); }
    inline void setIPAddress(const uint8_t *addr) { writeSIPR(addr); }
    inline void getIPAddress(uint8_t *addr) { readSIPR(addr); }
    inline void setRetransmissionTime(uint16_t timeout) { writeRTR(timeout); }
    inline void setRetransmissionCount(uint8_t retry) { writeRCR(retry); }

    static void execCmdSn(SOCKET s, SockCMD _cmd);

    static uint16_t write(uint16_t addr, const uint8_t *buf, uint16_t len);
    static uint8_t write(uint16_t addr, uint8_t data) { return (uint8_t)write(addr, &data, 1); }
    static uint16_t read(uint16_t addr, uint8_t *buf, uint16_t len);
    static uint8_t read(uint16_t addr)
    {
        uint8_t data;
        read(addr, &data, 1);
        return data;
    }

#define __GP_REGISTER8(name, address)                                                                                  \
    static inline void write##name(uint8_t _data) { write(address, _data); }                                           \
    static inline uint8_t read##name() { return read(address); }
#define __GP_REGISTER16(name, address)                                                                                 \
    static void write##name(uint16_t _data)                                                                            \
    {                                                                                                                  \
        uint8_t buf[2];                                                                                                \
        buf[0] = _data >> 8;                                                                                           \
        buf[1] = _data & 0xFF;                                                                                         \
        write(address, buf, 2);                                                                                        \
    }                                                                                                                  \
    static uint16_t read##name()                                                                                       \
    {                                                                                                                  \
        uint8_t buf[2];                                                                                                \
        read(address, buf, 2);                                                                                         \
        return (buf[0] << 8) | buf[1];                                                                                 \
    }
#define __GP_REGISTER_N(name, address, size)                                                                           \
    static uint16_t write##name(const uint8_t *_buff) { return write(address, _buff, size); }                          \
    static uint16_t read##name(uint8_t *_buff) { return read(address, _buff, size); }

    static W5100Linkstatus getLinkStatus();

public:
    __GP_REGISTER8(MR, 0x0000)
    __GP_REGISTER_N(GAR, 0x0001, 4)
    __GP_REGISTER_N(SUBR, 0x0005, 4)
    __GP_REGISTER_N(SHAR, 0x0009, 6)
    __GP_REGISTER_N(SIPR, 0x000F, 4)
    __GP_REGISTER8(IR, 0x0015)
    __GP_REGISTER8(IMR, 0x0016)
    __GP_REGISTER16(RTR, 0x0017)
    __GP_REGISTER8(RCR, 0x0019)
    __GP_REGISTER8(RMSR, 0x001A)
    __GP_REGISTER8(TMSR, 0x001B)
    __GP_REGISTER8(PATR, 0x001C)
    __GP_REGISTER8(PTIMER, 0x0028)
    __GP_REGISTER8(PMAGIC, 0x0029)
    __GP_REGISTER_N(UIPR, 0x002A, 4)
    __GP_REGISTER16(UPORT, 0x002E)
    __GP_REGISTER8(VERSIONR_W5200, 0x001F)
    __GP_REGISTER8(VERSIONR_W5500, 0x0039)
    __GP_REGISTER8(PSTATUS_W5200, 0x0035)
    __GP_REGISTER8(PHYCFGR_W5500, 0x002E)

#undef __GP_REGISTER8
#undef __GP_REGISTER16
#undef __GP_REGISTER_N

private:
    static uint16_t CH_BASE(void) { return CH_BASE_MSB << 8; }
    static uint8_t CH_BASE_MSB;
    static const uint16_t CH_SIZE = 0x0100;

    static inline uint8_t readSn(SOCKET s, uint16_t addr) { return read(CH_BASE() + s * CH_SIZE + addr); }
    static inline uint8_t writeSn(SOCKET s, uint16_t addr, uint8_t data)
    {
        return write(CH_BASE() + s * CH_SIZE + addr, data);
    }
    static inline uint16_t readSn(SOCKET s, uint16_t addr, uint8_t *buf, uint16_t len)
    {
        return read(CH_BASE() + s * CH_SIZE + addr, buf, len);
    }
    static inline uint16_t writeSn(SOCKET s, uint16_t addr, uint8_t *buf, uint16_t len)
    {
        return write(CH_BASE() + s * CH_SIZE + addr, buf, len);
    }

#define __SOCKET_REGISTER8(name, address)                                                                              \
    static inline void write##name(SOCKET _s, uint8_t _data) { writeSn(_s, address, _data); }                          \
    static inline uint8_t read##name(SOCKET _s) { return readSn(_s, address); }
#define __SOCKET_REGISTER16(name, address)                                                                             \
    static void write##name(SOCKET _s, uint16_t _data)                                                                 \
    {                                                                                                                  \
        uint8_t buf[2];                                                                                                \
        buf[0] = _data >> 8;                                                                                           \
        buf[1] = _data & 0xFF;                                                                                         \
        writeSn(_s, address, buf, 2);                                                                                  \
    }                                                                                                                  \
    static uint16_t read##name(SOCKET _s)                                                                              \
    {                                                                                                                  \
        uint8_t buf[2];                                                                                                \
        readSn(_s, address, buf, 2);                                                                                   \
        return (buf[0] << 8) | buf[1];                                                                                 \
    }
#define __SOCKET_REGISTER_N(name, address, size)                                                                       \
    static uint16_t write##name(SOCKET _s, uint8_t *_buff) { return writeSn(_s, address, _buff, size); }               \
    static uint16_t read##name(SOCKET _s, uint8_t *_buff) { return readSn(_s, address, _buff, size); }

public:
    __SOCKET_REGISTER8(SnMR, 0x0000)
    __SOCKET_REGISTER8(SnCR, 0x0001)
    __SOCKET_REGISTER8(SnIR, 0x0002)
    __SOCKET_REGISTER8(SnSR, 0x0003)
    __SOCKET_REGISTER16(SnPORT, 0x0004)
    __SOCKET_REGISTER_N(SnDHAR, 0x0006, 6)
    __SOCKET_REGISTER_N(SnDIPR, 0x000C, 4)
    __SOCKET_REGISTER16(SnDPORT, 0x0010)
    __SOCKET_REGISTER16(SnMSSR, 0x0012)
    __SOCKET_REGISTER8(SnPROTO, 0x0014)
    __SOCKET_REGISTER8(SnTOS, 0x0015)
    __SOCKET_REGISTER8(SnTTL, 0x0016)
    __SOCKET_REGISTER8(SnRX_SIZE, 0x001E)
    __SOCKET_REGISTER8(SnTX_SIZE, 0x001F)
    __SOCKET_REGISTER16(SnTX_FSR, 0x0020)
    __SOCKET_REGISTER16(SnTX_RD, 0x0022)
    __SOCKET_REGISTER16(SnTX_WR, 0x0024)
    __SOCKET_REGISTER16(SnRX_RSR, 0x0026)
    __SOCKET_REGISTER16(SnRX_RD, 0x0028)
    __SOCKET_REGISTER16(SnRX_WR, 0x002A)

#undef __SOCKET_REGISTER8
#undef __SOCKET_REGISTER16
#undef __SOCKET_REGISTER_N

private:
    static uint8_t chip;

public:
    static uint8_t getChip(void) { return chip; }
    static const uint16_t SSIZE = 2048;
    static const uint16_t SMASK = 0x07FF;
    static uint16_t SBASE(uint8_t socknum) { return chip == 51 ? socknum * SSIZE + 0x4000 : socknum * SSIZE + 0x8000; }
    static uint16_t RBASE(uint8_t socknum) { return chip == 51 ? socknum * SSIZE + 0x6000 : socknum * SSIZE + 0xC000; }
    static bool hasOffsetAddressMapping(void) { return chip == 55; }
    static void setSS(uint8_t) {}
};

extern W5100Class W5100;

#endif
