// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®

#include "Ethernet.h"
#include "utility/w5100.h"

#include <stdio.h>
#include <string.h>

#include <algorithm>

#include "harness.h"
#include "w5x00_chip.h"

EthernetClass Ethernet;
uint16_t EthernetServer::server_port[MAX_SOCK_NUM];
W5100Class W5100;
uint8_t W5100Class::chip = 51;
uint8_t W5100Class::CH_BASE_MSB = 0x04;
const uint16_t W5100Class::SSIZE;
const uint16_t W5100Class::SMASK;

namespace {

const uint16_t REG_MR = 0x00;
const uint16_t REG_CR = 0x01;
const uint16_t REG_IR = 0x02;
const uint16_t REG_SR = 0x03;
const uint16_t REG_DIPR = 0x0C;
const uint16_t REG_DPORT = 0x10;
const uint16_t REG_TX_FSR = 0x20;
const uint16_t REG_TX_RD = 0x22;
const uint16_t REG_TX_WR = 0x24;
const uint16_t REG_RX_RSR = 0x26;
const uint16_t REG_RX_RD = 0x28;
const uint16_t REG_RX_WR = 0x2A;
const uint16_t SOCKET_REGS = 0x0400;
const uint16_t TX_MEMORY = 0x4000;
const uint16_t RX_MEMORY = 0x6000;
const uint32_t MEMORY_END = 0x8000;
const uint32_t FIN_WAIT_MS = 1000;

/** What the fake keeps per socket besides its registers. */
struct Socket
{
    harness::Peer *peer = nullptr;
    bool refused = false;
    uint64_t syn_until_us = 0;
    uint64_t fin_until_us = 0;
    bool hold_free = false;
    uint16_t held_free = 0;
    uint16_t committed_rd = 0;
    uint32_t rx_read = 0;
};

uint8_t g_mem[MEMORY_END];
Socket g_sockets[w5x00_chip::SOCKETS];
uint32_t g_violations = 0;
std::string g_log;
int g_connect_socket = -1;
uint16_t g_initial_tx = 0;
uint16_t g_initial_rx = 0;

uint16_t reg(uint8_t s, uint16_t offset)
{
    return (uint16_t)(SOCKET_REGS + s * 0x100 + offset);
}

uint16_t get16(uint16_t addr)
{
    return (uint16_t)((g_mem[addr] << 8) | g_mem[addr + 1]);
}

void set16(uint16_t addr, uint16_t value)
{
    g_mem[addr] = (uint8_t)(value >> 8);
    g_mem[addr + 1] = (uint8_t)value;
}

uint8_t sr(uint8_t s)
{
    return g_mem[reg(s, REG_SR)];
}

void set_sr(uint8_t s, uint8_t value)
{
    g_mem[reg(s, REG_SR)] = value;
}

void violation(const std::string &what)
{
    g_violations++;
    g_log += what + "\n";
}

uint16_t tx_free(uint8_t s)
{
    if (g_sockets[s].hold_free)
        return g_sockets[s].held_free;
    return (uint16_t)(W5100Class::SSIZE - (uint16_t)(get16(reg(s, REG_TX_WR)) - get16(reg(s, REG_TX_RD))));
}

uint16_t rx_received(uint8_t s)
{
    return (uint16_t)(get16(reg(s, REG_RX_WR)) - g_sockets[s].committed_rd);
}

/** Moves the socket on with harness time: the connect completes or is refused, the peer's bytes arrive, FIN. */
void refresh(uint8_t s)
{
    Socket &k = g_sockets[s];
    if (sr(s) == SnSR::SYNSENT)
    {
        if (k.refused)
        {
            set_sr(s, SnSR::CLOSED);
            g_mem[reg(s, REG_IR)] |= SnIR::TIMEOUT;
            k.peer = nullptr;
        }
        else if (harness::now_us() >= k.syn_until_us)
        {
            set_sr(s, SnSR::ESTABLISHED);
            g_mem[reg(s, REG_IR)] |= SnIR::CON;
            harness::peer_established(k.peer);
        }
    }
    if (sr(s) == SnSR::FIN_WAIT && harness::now_us() >= k.fin_until_us)
        set_sr(s, SnSR::CLOSED);
    if ((sr(s) == SnSR::ESTABLISHED || sr(s) == SnSR::CLOSE_WAIT) && k.peer != nullptr)
    {
        const uint16_t space = (uint16_t)(W5100Class::SSIZE - rx_received(s));
        uint8_t incoming[W5100Class::SSIZE];
        const size_t n = harness::peer_take(k.peer, incoming, space);
        uint16_t wr = get16(reg(s, REG_RX_WR));
        for (size_t i = 0; i < n; i++)
        {
            g_mem[W5100Class::RBASE(s) + (wr & W5100Class::SMASK)] = incoming[i];
            wr++;
        }
        set16(reg(s, REG_RX_WR), wr);
        if (n > 0)
            g_mem[reg(s, REG_IR)] |= SnIR::RECV;
        if (sr(s) == SnSR::ESTABLISHED && harness::peer_eof(k.peer))
            set_sr(s, SnSR::CLOSE_WAIT);
    }
    set16(reg(s, REG_RX_RSR), rx_received(s));
    set16(reg(s, REG_TX_FSR), tx_free(s));
}

/** The firmware is done with its connection on socket `s`. */
void drop_peer(uint8_t s)
{
    Socket &k = g_sockets[s];
    if (k.peer != nullptr && k.peer->open)
        harness::peer_client_closed(k.peer);
    k.peer = nullptr;
}

void command(uint8_t s, uint8_t cmd)
{
    Socket &k = g_sockets[s];
    refresh(s);
    char line[128];
    switch (cmd)
    {
        case Sock_OPEN:
            if ((g_mem[reg(s, REG_MR)] & 0x0F) != (SnMR::TCP & 0x0F))
            {
                violation("OPEN of a socket whose mode is not TCP");
                return;
            }
            drop_peer(s);
            k = Socket();
            set16(reg(s, REG_TX_RD), g_initial_tx);
            set16(reg(s, REG_TX_WR), g_initial_tx);
            set16(reg(s, REG_RX_RD), g_initial_rx);
            set16(reg(s, REG_RX_WR), g_initial_rx);
            k.committed_rd = g_initial_rx;
            set_sr(s, SnSR::INIT);
            break;
        case Sock_CONNECT:
        {
            if (sr(s) != SnSR::INIT)
            {
                snprintf(line, sizeof line, "CONNECT on socket %u in state 0x%02X", (unsigned)s, (unsigned)sr(s));
                violation(line);
                return;
            }
            const uint8_t *ip = &g_mem[reg(s, REG_DIPR)];
            harness::Peer *p = harness::peer_at(ip, get16(reg(s, REG_DPORT)));
            const harness::ConnectOutcome outcome = harness::peer_attempt(p);
            g_connect_socket = s;
            k.peer = p;
            k.refused = outcome.refused;
            k.syn_until_us = harness::now_us() + (uint64_t)outcome.after_ms * 1000u;
            set_sr(s, SnSR::SYNSENT);
            break;
        }
        case Sock_DISCON:
            if (sr(s) == SnSR::ESTABLISHED || sr(s) == SnSR::CLOSE_WAIT)
            {
                drop_peer(s);
                set_sr(s, SnSR::FIN_WAIT);
                k.fin_until_us = harness::now_us() + (uint64_t)FIN_WAIT_MS * 1000u;
            }
            break;
        case Sock_CLOSE:
            drop_peer(s);
            set_sr(s, SnSR::CLOSED);
            break;
        case Sock_SEND:
        case Sock_SEND_KEEP:
        {
            const uint16_t rd = get16(reg(s, REG_TX_RD));
            const uint16_t wr = get16(reg(s, REG_TX_WR));
            const uint16_t pending = (uint16_t)(wr - rd);
            const uint16_t free_before = k.hold_free ? k.held_free : W5100Class::SSIZE;
            if (pending > free_before)
            {
                snprintf(line, sizeof line, "SEND of %u bytes on socket %u with %u free", (unsigned)pending,
                         (unsigned)s, (unsigned)free_before);
                violation(line);
            }
            if (sr(s) != SnSR::ESTABLISHED && sr(s) != SnSR::CLOSE_WAIT)
            {
                snprintf(line, sizeof line, "SEND on socket %u in state 0x%02X", (unsigned)s, (unsigned)sr(s));
                violation(line);
            }
            else if (k.peer != nullptr && !harness::peer_closed(k.peer))
            {
                uint8_t out[W5100Class::SSIZE];
                const uint16_t count = std::min(pending, W5100Class::SSIZE);
                for (uint16_t i = 0; i < count; i++)
                    out[i] = g_mem[W5100Class::SBASE(s) + ((uint16_t)(rd + i) & W5100Class::SMASK)];
                harness::peer_receive(k.peer, out, count);
            }
            set16(reg(s, REG_TX_RD), wr);
            if (k.hold_free)
                k.held_free = (uint16_t)(free_before > pending ? free_before - pending : 0);
            g_mem[reg(s, REG_IR)] |= SnIR::SEND_OK;
            break;
        }
        case Sock_RECV:
            k.committed_rd = get16(reg(s, REG_RX_RD));
            break;
        case Sock_LISTEN:
            set_sr(s, SnSR::LISTEN);
            break;
        default:
            break;
    }
    refresh(s);
}

/** Checks one byte the firmware reads from receive memory against what the chip reported received. */
void check_rx_read(uint16_t addr)
{
    const uint8_t s = (uint8_t)((addr - RX_MEMORY) / W5100Class::SSIZE);
    if (s >= w5x00_chip::SOCKETS)
        return;
    const uint16_t offset = (uint16_t)((addr - RX_MEMORY) % W5100Class::SSIZE);
    const uint16_t start = (uint16_t)(g_sockets[s].committed_rd & W5100Class::SMASK);
    const uint16_t ahead = (uint16_t)((offset - start) & W5100Class::SMASK);
    g_sockets[s].rx_read++;
    if (ahead >= rx_received(s))
    {
        char line[128];
        snprintf(line, sizeof line, "read of receive offset %u on socket %u, outside the %u bytes received from %u",
                 (unsigned)offset, (unsigned)s, (unsigned)rx_received(s), (unsigned)start);
        violation(line);
    }
}

/** Checks one byte the firmware writes to transmit memory against the free space the chip reported. */
void check_tx_write(uint16_t addr)
{
    const uint8_t s = (uint8_t)((addr - TX_MEMORY) / W5100Class::SSIZE);
    if (s >= w5x00_chip::SOCKETS)
        return;
    const uint16_t offset = (uint16_t)((addr - TX_MEMORY) % W5100Class::SSIZE);
    const uint16_t start = (uint16_t)(get16(reg(s, REG_TX_WR)) & W5100Class::SMASK);
    const uint16_t ahead = (uint16_t)((offset - start) & W5100Class::SMASK);
    if (ahead >= tx_free(s))
    {
        char line[128];
        snprintf(line, sizeof line, "write of transmit offset %u on socket %u, outside the %u bytes free from %u",
                 (unsigned)offset, (unsigned)s, (unsigned)tx_free(s), (unsigned)start);
        violation(line);
    }
}

}

void EthernetClass::MACAddress(uint8_t *mac)
{
    memcpy(mac, &g_mem[0x0009], 6);
}

uint8_t W5100Class::init(void)
{
    const uint8_t mac[6] = {0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x02};
    memcpy(&g_mem[0x0009], mac, sizeof mac);
    return 1;
}

W5100Linkstatus W5100Class::getLinkStatus()
{
    return LINK_ON;
}

void W5100Class::execCmdSn(SOCKET s, SockCMD cmd)
{
    writeSnCR(s, (uint8_t)cmd);
}

uint16_t W5100Class::write(uint16_t addr, const uint8_t *buf, uint16_t len)
{
    for (uint16_t i = 0; i < len; i++)
    {
        const uint32_t a = (uint32_t)addr + i;
        if (a >= MEMORY_END)
        {
            violation("write past the chip's address space");
            return i;
        }
        if (a >= SOCKET_REGS && a < SOCKET_REGS + w5x00_chip::SOCKETS * 0x100 && (a - SOCKET_REGS) % 0x100 == REG_CR)
        {
            command((uint8_t)((a - SOCKET_REGS) / 0x100), buf[i]);
            continue;
        }
        if (a >= TX_MEMORY && a < RX_MEMORY)
            check_tx_write((uint16_t)a);
        g_mem[a] = buf[i];
    }
    return len;
}

uint16_t W5100Class::read(uint16_t addr, uint8_t *buf, uint16_t len)
{
    if (addr >= SOCKET_REGS && addr < SOCKET_REGS + w5x00_chip::SOCKETS * 0x100)
        refresh((uint8_t)((addr - SOCKET_REGS) / 0x100));
    for (uint16_t i = 0; i < len; i++)
    {
        const uint32_t a = (uint32_t)addr + i;
        if (a >= MEMORY_END)
        {
            violation("read past the chip's address space");
            return i;
        }
        if (a >= RX_MEMORY)
            check_rx_read((uint16_t)a);
        buf[i] = g_mem[a];
    }
    return len;
}

namespace w5x00_chip {

uint32_t violations()
{
    return g_violations;
}

const std::string &violation_log()
{
    return g_log;
}

int connect_socket()
{
    return g_connect_socket;
}

uint8_t status(uint8_t s)
{
    refresh(s);
    return sr(s);
}

void listen(uint8_t s, uint16_t port)
{
    g_mem[reg(s, REG_MR)] = SnMR::TCP;
    set_sr(s, SnSR::LISTEN);
    EthernetServer::server_port[s] = port;
}

void set_initial_pointers(uint16_t tx, uint16_t rx)
{
    g_initial_tx = tx;
    g_initial_rx = rx;
}

void hold_tx_free(uint8_t s, uint16_t free_bytes)
{
    g_sockets[s].hold_free = true;
    g_sockets[s].held_free = free_bytes;
    refresh(s);
}

void release_tx_free(uint8_t s)
{
    g_sockets[s].hold_free = false;
    refresh(s);
}

uint32_t rx_bytes_read(uint8_t s)
{
    return g_sockets[s].rx_read;
}

}
