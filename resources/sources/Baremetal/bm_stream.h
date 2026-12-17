// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
bm_stream.h - the byte stream the bare-metal MQTT client talks through

A Transport is one outbound byte stream to a broker; every call returns at once.
An Outbox holds the bytes queued but not yet sent, across passes.
*/

#ifndef BM_STREAM_H
#define BM_STREAM_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "mqtt_config.h"

#if MQTT_ENABLED

#include "openplc_mqtt.h"

namespace bm_stream {

/** Outcome of Transport::open(). */
enum OpenResult : uint8_t
{
    /** The connect started; poll() follows it. */
    OPEN_STARTED,
    /** This pass's connect attempt is taken: nothing was tried, open again in a later pass. */
    OPEN_DENIED,
    /** No connect could start: the network link is down or no socket is free. */
    OPEN_FAILED
};

/** State of a Transport's stream. */
enum StreamState : uint8_t
{
    STREAM_CLOSED,
    STREAM_CONNECTING,
    STREAM_OPEN,
    STREAM_FAILED
};

/** One outbound byte stream. Never blocks, except where the board's connect does (see baremetal_net.h). */
class Transport
{
public:
    /** Starts connecting to `ip`:`port`, bounded by `timeout_ms`; takes the pass's connect attempt first. */
    virtual OpenResult open(const uint8_t ip[4], uint16_t port, uint32_t timeout_ms) = 0;

    /** Advances a connect in progress and reports the stream's state. */
    virtual StreamState poll() = 0;

    /** Moves up to `cap` received bytes into `buf`: the count, 0 when nothing is there, -1 once the stream ended. */
    virtual int32_t read(uint8_t* buf, size_t cap) = 0;

    /** Queues as much of `buf` as the stream takes now: the bytes taken, 0 when there is no room, -1 once lost. */
    virtual int32_t send_some(const uint8_t* buf, size_t len) = 0;

    /** Closes the stream without waiting. Idempotent. */
    virtual void close() = 0;

    /** Why the last open() returned OPEN_FAILED or poll() reported STREAM_FAILED. */
    virtual openplc_mqtt_err open_error() const { return OPENPLC_MQTT_ERR_BROKER_UNREACHABLE; }

protected:
    ~Transport() {}
};

/** The plain TCP transport of MQTT connection `index`, 0 to MQTT_MAX_CONNECTIONS - 1. */
Transport& plain(uint8_t index);

/** Copies the MAC address of the board's network interface into `mac`. */
void device_mac(uint8_t mac[6]);

/** Bytes queued for a Transport in a caller's buffer, with the cursor of what was already sent. Sent bytes are
 *  wiped from the buffer. */
class Outbox
{
public:
    Outbox(uint8_t* buf, size_t cap) : buf_(buf), cap_(cap), head_(0), tail_(0), queued_(0), sent_(0) {}

    /** Free room at the end, after moving the unsent bytes to the start of the buffer. */
    size_t room()
    {
        if (head_ > 0)
        {
            const size_t pending = tail_ - head_;
            memmove(buf_, buf_ + head_, pending);
            memset(buf_ + pending, 0, tail_ - pending);
            head_ = 0;
            tail_ = pending;
        }
        return cap_ - tail_;
    }

    /** Where the next bytes are written; call room() first and write at most that much. */
    uint8_t* tail() { return buf_ + tail_; }

    /** Takes `n` bytes written at tail() into the queue. */
    void commit(size_t n)
    {
        tail_ += n;
        queued_ += n;
    }

    /** Bytes queued and not yet sent. */
    size_t pending() const { return tail_ - head_; }

    /** Bytes ever queued, a mark a caller compares with sent(). */
    uint32_t queued() const { return queued_; }

    /** Bytes ever sent. */
    uint32_t sent() const { return sent_; }

    /** Sends queued bytes until the stream takes no more: the bytes sent, or -1 once the stream is lost. */
    int32_t flush(Transport& stream)
    {
        int32_t total = 0;
        while (head_ < tail_)
        {
            const int32_t n = stream.send_some(buf_ + head_, tail_ - head_);
            if (n < 0)
                return -1;
            if (n == 0)
                break;
            head_ += (size_t)n;
            sent_ += (uint32_t)n;
            total += n;
        }
        if (head_ == tail_ && tail_ > 0)
        {
            memset(buf_, 0, tail_);
            head_ = 0;
            tail_ = 0;
        }
        return total;
    }

    /** Drops everything queued, wiping it, and counts every byte ever queued as sent. */
    void clear()
    {
        memset(buf_, 0, tail_);
        head_ = 0;
        tail_ = 0;
        sent_ = queued_;
    }

private:
    uint8_t* buf_;
    size_t cap_;
    size_t head_;
    size_t tail_;
    uint32_t queued_;
    uint32_t sent_;
};

}

#endif

#endif
