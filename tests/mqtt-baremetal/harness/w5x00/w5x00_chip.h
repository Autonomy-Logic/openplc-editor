// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
w5x00_chip.h - what a test sees of the fake W5100 behind utility/w5100.h.

The chip checks every access the firmware makes: a read of a socket's receive
memory outside what the chip reports received (from Sn_RX_RD, Sn_RX_RSR bytes,
wrapping at the buffer end), a write of transmit memory outside the free space
the chip reports (from Sn_TX_WR, Sn_TX_FSR bytes), and a SEND of more bytes than
were free each count as a violation, kept with a line saying what happened.
*/

#ifndef MQTT_BM_W5X00_CHIP_H
#define MQTT_BM_W5X00_CHIP_H

#include <stdint.h>

#include <string>

namespace w5x00_chip {

/** Number of sockets of the chip. */
const uint8_t SOCKETS = 4;

/** Accesses outside what the chip reported, since the test started. */
uint32_t violations();

/** One line per violation. */
const std::string &violation_log();

/** The socket the last CONNECT command was issued on, or -1. */
int connect_socket();

/** Status register of socket `s`. */
uint8_t status(uint8_t s);

/** Puts socket `s` in LISTEN on `port` for the library: its status and EthernetServer::server_port[s]. */
void listen(uint8_t s, uint16_t port);

/** The read and write pointers a socket starts with after OPEN, so a test can place them near the buffer end. */
void set_initial_pointers(uint16_t tx, uint16_t rx);

/** Reports `free_bytes` as the TX free size of socket `s` until cleared; the peer drains nothing meanwhile. */
void hold_tx_free(uint8_t s, uint16_t free_bytes);

/** Ends hold_tx_free(): the whole buffer is free again. */
void release_tx_free(uint8_t s);

/** Bytes the firmware moved out of the chip's receive memory of socket `s`, through read(). */
uint32_t rx_bytes_read(uint8_t s);

}

#endif
