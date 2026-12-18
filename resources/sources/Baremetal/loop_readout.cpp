// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®

#include "loop_readout.h"

#ifdef LOOP_TEST_READOUT

#include "bm_tls.h"

namespace {

/** A scan start was recorded since the last reset, so the next one gives an interval. */
bool g_started = false;
uint32_t g_last_start_us = 0;
uint32_t g_max_interval_us = 0;
uint32_t g_overruns = 0;
uint32_t g_scans = 0;

}

void loop_readout_scan_start(uint32_t now_us, uint32_t due_us, uint32_t period_us)
{
    if (g_started)
    {
        const uint32_t interval = now_us - g_last_start_us;
        if (interval > g_max_interval_us)
            g_max_interval_us = interval;
    }
    const int32_t late = (int32_t)(now_us - due_us);
    if (late > 0 && (uint32_t)late > period_us)
        g_overruns++;
    g_started = true;
    g_last_start_us = now_us;
    g_scans++;
}

void loop_readout_words(uint32_t words[LOOP_READOUT_WORDS])
{
    words[0] = g_max_interval_us;
    words[1] = g_overruns;
#if BM_TLS_ENABLED
    words[2] = bm_tls::handshakes_completed();
    words[3] = bm_tls::max_handshakes_in_progress();
#else
    words[2] = 0;
    words[3] = 0;
#endif
    words[4] = g_scans;
}

void loop_readout_reset(void)
{
    g_started = false;
    g_max_interval_us = 0;
    g_overruns = 0;
    g_scans = 0;
#if BM_TLS_ENABLED
    bm_tls::reset_counts();
#endif
}

#endif
