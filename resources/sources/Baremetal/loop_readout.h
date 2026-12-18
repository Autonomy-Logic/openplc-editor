// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
loop_readout.h - test-only counters of the PLC loop, read with FC 0x51

Compiled in only with LOOP_TEST_READOUT (`openplc-cli compile
--loop-test-readout`): scan timing taken at each scan start, and the TLS
handshake counts of bm_tls when the build has TLS.
*/

#ifndef LOOP_READOUT_H
#define LOOP_READOUT_H

#include "modbus_config.h"

#ifdef LOOP_TEST_READOUT

#include <stdint.h>

/** Words loop_readout_words() writes. */
#define LOOP_READOUT_WORDS 5

/** Records a scan start at `now_us`, due at `due_us`, for a task period of `period_us`. */
void loop_readout_scan_start(uint32_t now_us, uint32_t due_us, uint32_t period_us);

/** Writes the longest interval between scan starts (us), the scan overruns (a start more than one period after its
 *  due time), the TLS handshakes completed, the most TLS handshakes in progress at once and the scans counted. */
void loop_readout_words(uint32_t words[LOOP_READOUT_WORDS]);

/** Starts every count over. */
void loop_readout_reset(void);

#endif

#endif
