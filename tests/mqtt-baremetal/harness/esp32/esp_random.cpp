// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®

#include "esp_random.h"

#include <string.h>

#include <mutex>

namespace {

std::mutex g_lock;
uint64_t g_state = 0x0123456789ABCDEFull;

/** The next word of a splitmix64 sequence, under the lock. */
uint64_t next_word()
{
    std::lock_guard<std::mutex> guard(g_lock);
    uint64_t z = (g_state += 0x9E3779B97F4A7C15ull);
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ull;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBull;
    return z ^ (z >> 31);
}

}

extern "C" uint32_t esp_random(void)
{
    return (uint32_t)next_word();
}

extern "C" void esp_fill_random(void *buf, size_t len)
{
    uint8_t *out = (uint8_t *)buf;
    while (len > 0)
    {
        const uint64_t word = next_word();
        const size_t n = len < sizeof word ? len : sizeof word;
        memcpy(out, &word, n);
        out += n;
        len -= n;
    }
}
