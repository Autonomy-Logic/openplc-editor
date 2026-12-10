// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
tls_watch.h - what the firmware's TLS handshakes did, seen from the mbedTLS
calls that run them

run.mjs links the TLS programs with -Wl,--wrap for mbedtls_ssl_handshake,
mbedtls_ssl_handshake_step, mbedtls_ssl_setup, mbedtls_ssl_session_reset and
mbedtls_ssl_free, so every call the firmware makes passes here first: a
handshake is in progress on a context from its first handshake call until one
returns 0 or an error other than "call again", or the context is set up, reset
or freed. The harness TLS server calls the __real_ functions and is not seen.
*/

#ifndef MQTT_BM_TLS_WATCH_H
#define MQTT_BM_TLS_WATCH_H

#include <stdint.h>

#include "mbedtls/ssl.h"

extern "C" {
int __real_mbedtls_ssl_handshake(mbedtls_ssl_context *ssl);
int __real_mbedtls_ssl_handshake_step(mbedtls_ssl_context *ssl);
int __real_mbedtls_ssl_setup(mbedtls_ssl_context *ssl, const mbedtls_ssl_config *conf);
int __real_mbedtls_ssl_session_reset(mbedtls_ssl_context *ssl);
void __real_mbedtls_ssl_free(mbedtls_ssl_context *ssl);
}

namespace harness {

/** Figures over the firmware's handshake calls since the test started. */
struct HandshakeWatch
{
    uint32_t started = 0;
    uint32_t completed = 0;
    uint32_t failed = 0;
    /** Handshakes ended by a setup, reset or free of their context before they completed or failed. */
    uint32_t abandoned = 0;
    /** Most handshakes in progress at the same time. */
    uint32_t max_in_progress = 0;
    uint32_t calls_on_loop_thread = 0;
    uint32_t calls_off_loop_thread = 0;
    /** The held call went on because the loop ran its passes. */
    bool hold_released_by_passes = false;
    /** The held call went on because 30 s of real time passed first. */
    bool hold_timed_out = false;
};

/** The figures so far. */
HandshakeWatch handshake_watch();

/** The next handshake call off the loop thread waits until the loop ran `passes` more passes, 30 s of real time at most. */
void hold_next_off_loop_call(uint32_t passes);

}

#endif
