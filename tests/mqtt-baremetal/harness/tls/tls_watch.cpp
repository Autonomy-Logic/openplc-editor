// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®

#include "tls_watch.h"

#include <algorithm>
#include <mutex>
#include <set>

#include "harness.h"

namespace {

std::mutex g_lock;
std::set<const mbedtls_ssl_context *> g_in_progress;
harness::HandshakeWatch g_watch;
bool g_hold_armed = false;
uint32_t g_hold_passes = 0;

/** Ends the handshake of `ssl` without an outcome, when one was in progress. */
void forget(const mbedtls_ssl_context *ssl)
{
    std::lock_guard<std::mutex> guard(g_lock);
    if (g_in_progress.erase(ssl) > 0)
        g_watch.abandoned++;
}

/** Whether `r` from a handshake call means "call again" rather than an outcome. */
bool call_again(int r)
{
    return r == MBEDTLS_ERR_SSL_WANT_READ || r == MBEDTLS_ERR_SSL_WANT_WRITE ||
           r == MBEDTLS_ERR_SSL_ASYNC_IN_PROGRESS || r == MBEDTLS_ERR_SSL_CRYPTO_IN_PROGRESS;
}

/** Records one handshake call of the firmware on `ssl`, holding it when a hold is armed, and makes it with `real`. */
int watched(mbedtls_ssl_context *ssl, int (*real)(mbedtls_ssl_context *))
{
    bool hold = false;
    uint64_t target = 0;
    {
        std::lock_guard<std::mutex> guard(g_lock);
        const bool loop = harness::on_loop_thread();
        (loop ? g_watch.calls_on_loop_thread : g_watch.calls_off_loop_thread)++;
        if (g_in_progress.insert(ssl).second)
        {
            g_watch.started++;
            g_watch.max_in_progress = std::max(g_watch.max_in_progress, (uint32_t)g_in_progress.size());
        }
        if (g_hold_armed && !loop)
        {
            g_hold_armed = false;
            hold = true;
            target = harness::passes_run() + g_hold_passes;
        }
    }
    if (hold)
    {
        const bool released = harness::wait_for_passes(target, 30000);
        std::lock_guard<std::mutex> guard(g_lock);
        (released ? g_watch.hold_released_by_passes : g_watch.hold_timed_out) = true;
    }
    const int r = real(ssl);
    std::lock_guard<std::mutex> guard(g_lock);
    if (r == 0 && g_in_progress.erase(ssl) > 0)
        g_watch.completed++;
    else if (r != 0 && !call_again(r) && g_in_progress.erase(ssl) > 0)
        g_watch.failed++;
    return r;
}

}

namespace harness {

HandshakeWatch handshake_watch()
{
    std::lock_guard<std::mutex> guard(g_lock);
    return g_watch;
}

void hold_next_off_loop_call(uint32_t passes)
{
    std::lock_guard<std::mutex> guard(g_lock);
    g_hold_armed = true;
    g_hold_passes = passes;
}

}

extern "C" int __wrap_mbedtls_ssl_handshake(mbedtls_ssl_context *ssl)
{
    return watched(ssl, __real_mbedtls_ssl_handshake);
}

extern "C" int __wrap_mbedtls_ssl_handshake_step(mbedtls_ssl_context *ssl)
{
    return watched(ssl, __real_mbedtls_ssl_handshake_step);
}

extern "C" int __wrap_mbedtls_ssl_setup(mbedtls_ssl_context *ssl, const mbedtls_ssl_config *conf)
{
    forget(ssl);
    return __real_mbedtls_ssl_setup(ssl, conf);
}

extern "C" int __wrap_mbedtls_ssl_session_reset(mbedtls_ssl_context *ssl)
{
    forget(ssl);
    return __real_mbedtls_ssl_session_reset(ssl);
}

extern "C" void __wrap_mbedtls_ssl_free(mbedtls_ssl_context *ssl)
{
    forget(ssl);
    __real_mbedtls_ssl_free(ssl);
}
