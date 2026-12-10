// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
tls_worker_test.cpp - the TLS handshake worker (C14) as the program sees it:
handshakes run one at a time and, with the worker on its own thread, never on
the loop thread nor holding it (TC79, AC19 b3); a disable during a handshake
closes without waiting and leaves the connection usable again (C14); forced
handshake restarts follow the backoff and never overlap (AS-ED-05). Every
handshake call of the firmware is seen through tls/tls_watch.h. Built twice:
in the TLS environment with the worker inline, in harness time, and in the
tls_thread environment (HARNESS_TLS_THREAD) with the worker on a pthread,
under ThreadSanitizer and under AddressSanitizer; there the loop runs at most
one pass per ms of real time, so harness time runs at most SCAN_MS times as fast
as real time, waits are bounded in real time and the connect timeout is set out
of the way, and every test ends with its clients disabled and every connection
closed, so the worker holds no job when the process exits. The recording TLS
servers listen at 127.0.0.1 with the per-run PKI; MQTT_CLIENT names CA
"plant-ca".
*/

#include <chrono>
#include <thread>
#include <utility>

#include "harness.h"
#include "tls/tls_peer.h"
#include "tls/tls_watch.h"

using namespace harness;

namespace {

#ifdef HARNESS_TLS_THREAD
const bool WORKER_THREAD = true;
#else
const bool WORKER_THREAD = false;
#endif

/** Delays between a failed handshake and the next attempt (BR55), the first five. */
const std::vector<uint32_t> BACKOFF_MS = {1000, 2000, 4000, 8000, 16000};

/** MQTT_CLIENT with TLS at its default to 127.0.0.1:`port`, CA "plant-ca". */
void set_tls_client(MqttClient &client, uint16_t port)
{
    client.set_broker("127.0.0.1");
    client.set_port(port);
    client.set_tls(true);
    client.set_ca_cert("plant-ca");
    if (WORKER_THREAD)
        client.cfg.connect_timeout_ms = 600000;
}

/** Real time each pass takes at least with the worker thread, so harness time never outruns a handshake. */
const std::chrono::milliseconds PASS_PACE(1);

/**
 * Runs passes of `scan`, one per PASS_PACE of real time at most, until `done()` holds or `real_limit` of real time
 * pass, adding them to `stats`; true when it held.
 */
bool paced_until(const std::function<void()> &scan, const std::function<bool()> &done,
                 std::chrono::steady_clock::duration real_limit, Stats &stats)
{
    const std::chrono::steady_clock::time_point until = std::chrono::steady_clock::now() + real_limit;
    while (std::chrono::steady_clock::now() < until)
    {
        const std::chrono::steady_clock::time_point next = std::chrono::steady_clock::now() + PASS_PACE;
        stats.add(pass(scan));
        if (done())
            return true;
        std::this_thread::sleep_until(next);
    }
    return false;
}

/**
 * Runs passes of `scan` until `done()` holds, adding them to `stats`: within `max_ms` of harness time with the worker
 * inline, within 60 s of real time with the worker thread. True when it held.
 */
bool drive(const std::function<void()> &scan, const std::function<bool()> &done, uint32_t max_ms, Stats &stats)
{
    if (!WORKER_THREAD)
        return run_until(scan, done, max_ms, stats);
    return paced_until(scan, done, std::chrono::seconds(60), stats);
}

/**
 * With the worker thread, disables `clients` when the test returns and runs paced passes of `scan` until no peer of
 * `peers` holds an open connection, 30 s of real time at most: the worker then holds no job and touches no peer.
 */
class SettleOnReturn
{
public:
    SettleOnReturn(std::vector<MqttClient *> clients, std::vector<Peer *> peers, std::function<void()> scan)
        : clients_(std::move(clients)), peers_(std::move(peers)), scan_(std::move(scan))
    {
    }

    SettleOnReturn(const SettleOnReturn &) = delete;
    SettleOnReturn &operator=(const SettleOnReturn &) = delete;

    ~SettleOnReturn()
    {
        if (!WORKER_THREAD)
            return;
        for (MqttClient *client : clients_)
            client->enable = false;
        Stats stats;
        const bool settled = paced_until(scan_,
                                         [&] {
                                             Lock lock;
                                             for (const Peer *p : peers_)
                                             {
                                                 if (p->open)
                                                     return false;
                                             }
                                             return true;
                                         },
                                         std::chrono::seconds(30), stats);
        if (!settled)
            fail(__FILE__, __LINE__, "a connection stayed open 30 s after every client was disabled");
    }

private:
    std::vector<MqttClient *> clients_;
    std::vector<Peer *> peers_;
    std::function<void()> scan_;
};

/** Whether connection number `n` (1 = the first) of `p` exists and the device closed it. */
bool closed_by_device(const Peer &p, size_t n)
{
    Lock lock;
    return p.connections.size() >= n && p.connections[n - 1].closed_by_client;
}

/** Connect attempts that reached `p`. */
uint32_t attempts_of(const Peer &p)
{
    Lock lock;
    return p.attempts;
}

/**
 * Empty when each of the first five attempts after a failed handshake on `p` came at least BACKOFF_MS after the
 * connection before it ended (reset by the server or closed by the device); otherwise the first that came sooner.
 */
std::string sooner_than_backoff(const Peer &p)
{
    Lock lock;
    for (size_t i = 0; i < BACKOFF_MS.size() && i + 1 < p.attempt_ms.size() && i < p.connections.size(); i++)
    {
        const PeerConnection &c = p.connections[i];
        uint64_t ended = c.peer_closed_ms;
        if (ended == 0 || (c.client_closed_ms != 0 && c.client_closed_ms < ended))
            ended = c.client_closed_ms;
        const uint64_t gap = p.attempt_ms[i + 1] - ended;
        if (ended == 0 || gap < BACKOFF_MS[i])
            return "attempt " + std::to_string(i + 2) + " came " + std::to_string(gap) + " ms after connection " +
                   std::to_string(i + 1) + " ended, not at least " + std::to_string(BACKOFF_MS[i]) + " ms";
    }
    return "";
}

}

HARNESS_TEST(tc79_handshakes_run_one_at_a_time)
{
    const uint32_t cycles = 10;
    Peer &first = tls_broker(127, 0, 0, 1, 8883, TlsPeerOptions());
    Peer &second = tls_broker(127, 0, 0, 1, 8884, TlsPeerOptions());
    MqttClient a;
    MqttClient b;
    set_tls_client(a, 8883);
    set_tls_client(b, 8884);
    const std::function<void()> scan = [&] {
        a.scan();
        b.scan();
    };
    const SettleOnReturn settle({&a, &b}, {&first, &second}, scan);
    Stats stats;
    for (uint32_t cycle = 1; cycle <= cycles; cycle++)
    {
        a.enable = true;
        b.enable = true;
        EXPECT(drive(scan, [&] { return a.status.connected && b.status.connected; }, 30000, stats),
               "cycle " + std::to_string(cycle) + ": the two TLS clients did not both end connected: " +
                   code_names(a.codes) + " / " + code_names(b.codes));
        a.enable = false;
        b.enable = false;
        EXPECT(drive(scan, [&] { return closed_by_device(first, cycle) && closed_by_device(second, cycle); }, 5000,
                     stats),
               "cycle " + std::to_string(cycle) + ": the device did not close both connections after the disable");
    }

    const HandshakeWatch watch = handshake_watch();
    EXPECT(watch.completed == 2 * cycles && watch.failed == 0,
           std::to_string(watch.completed) + " handshakes completed and " + std::to_string(watch.failed) +
               " failed, not " + std::to_string(2 * cycles) + " and 0");
    EXPECT(watch.max_in_progress == 1,
           std::to_string(watch.max_in_progress) + " handshakes were in progress at the same time");
}

#ifdef HARNESS_TLS_THREAD
HARNESS_TEST(tc79_no_handshake_call_on_the_loop_thread)
{
    Peer &p = tls_broker(127, 0, 0, 1, 8883, TlsPeerOptions());
    MqttClient a;
    set_tls_client(a, 8883);
    const std::function<void()> scan = [&] { a.scan(); };
    const SettleOnReturn settle({&a}, {&p}, scan);
    hold_next_off_loop_call(25);
    a.enable = true;
    Stats stats;
    EXPECT(drive(scan, [&] { return a.status.connected; }, 0, stats),
           "MQTT_CLIENT never reported connected: " + code_names(a.codes));

    const HandshakeWatch watch = handshake_watch();
    EXPECT(watch.calls_on_loop_thread == 0,
           std::to_string(watch.calls_on_loop_thread) + " handshake calls ran on the loop thread");
    EXPECT(watch.calls_off_loop_thread > 0, "no handshake call ran off the loop thread");
    EXPECT(watch.hold_released_by_passes && !watch.hold_timed_out,
           "the loop did not run 25 passes while a handshake call was held: it waited for the worker");
    EXPECT(watch.completed == 1, std::to_string(watch.completed) + " handshakes completed, not 1");
}
#endif

HARNESS_TEST(c14_disable_during_handshake_closes_without_waiting)
{
    TlsPeerOptions options;
    options.first_flight_delay_ms = 3000;
    Peer &p = tls_broker(127, 0, 0, 1, 8883, options);
    MqttClient a;
    set_tls_client(a, 8883);
    const std::function<void()> scan = [&] { a.scan(); };
    const SettleOnReturn settle({&a}, {&p}, scan);
    a.enable = true;
    Stats before;
    EXPECT(drive(scan,
                 [&] {
                     const std::vector<TlsConnectionRecord> records = tls_records(p);
                     return !records.empty() && records.back().client_hello;
                 },
                 5000, before),
           "the handshake never reached the server");

    a.enable = false;
    Stats after;
    EXPECT(drive(scan, [&] { return closed_by_device(p, 1); }, 10000, after),
           "the device never closed the connection of the client disabled during its handshake");
    EXPECT(after.max_hold_ms == 0, "a pass after the disable held the loop " + std::to_string(after.max_hold_ms) + " ms");
    EXPECT(application_bytes(p) == 0, "application data followed the disable");

    a.enable = true;
    EXPECT(drive(scan, [&] { return a.status.connected; }, 30000, after),
           "MQTT_CLIENT did not connect again after the cancelled handshake: " + code_names(a.codes));
    const HandshakeWatch watch = handshake_watch();
    EXPECT(watch.max_in_progress == 1,
           std::to_string(watch.max_in_progress) + " handshakes were in progress at the same time");
}

HARNESS_ROW(as_ed_05_forced_handshake_restarts, reset_before_each_handshake_ends)
{
    TlsPeerOptions options;
    options.reset_after_first_flight = true;
    Peer &first = tls_broker(127, 0, 0, 1, 8883, options);
    Peer &second = tls_broker(127, 0, 0, 1, 8884, options);
    MqttClient a;
    MqttClient b;
    set_tls_client(a, 8883);
    set_tls_client(b, 8884);
    a.enable = true;
    b.enable = true;
    const std::function<void()> scan = [&] {
        a.scan();
        b.scan();
    };
    const SettleOnReturn settle({&a, &b}, {&first, &second}, scan);
    Stats stats;
    if (WORKER_THREAD)
        drive(scan, [&] { return attempts_of(first) >= 6 && attempts_of(second) >= 6; }, 0, stats);
    else
        run_for(scan, 60000, stats);

    EXPECT(attempts_of(first) >= 6 && attempts_of(second) >= 6,
           "the clients made " + std::to_string(attempts_of(first)) + " and " + std::to_string(attempts_of(second)) +
               " attempts, not at least 6 each");
    EXPECT(!a.ever_connected && !b.ever_connected, "a client reported connected through reset handshakes");
    EXPECT(reported(a.codes, OPENPLC_MQTT_ERR_TLS_HANDSHAKE_FAILED) &&
               reported(b.codes, OPENPLC_MQTT_ERR_TLS_HANDSHAKE_FAILED),
           "the clients reported " + code_names(a.codes) + " / " + code_names(b.codes) + ", not TLS handshake failed");
    const std::string first_early = sooner_than_backoff(first);
    const std::string second_early = sooner_than_backoff(second);
    EXPECT(first_early.empty(), "first client: " + first_early);
    EXPECT(second_early.empty(), "second client: " + second_early);
    const HandshakeWatch watch = handshake_watch();
    EXPECT(watch.max_in_progress == 1,
           std::to_string(watch.max_in_progress) + " handshakes were in progress at the same time");
}

HARNESS_ROW(as_ed_05_forced_handshake_restarts, control_left_alone)
{
    Peer &first = tls_broker(127, 0, 0, 1, 8883, TlsPeerOptions());
    Peer &second = tls_broker(127, 0, 0, 1, 8884, TlsPeerOptions());
    MqttClient a;
    MqttClient b;
    set_tls_client(a, 8883);
    set_tls_client(b, 8884);
    const std::function<void()> scan = [&] {
        a.scan();
        b.scan();
    };
    const SettleOnReturn settle({&a, &b}, {&first, &second}, scan);
    a.enable = true;
    b.enable = true;
    Stats stats;
    EXPECT(drive(scan, [&] { return a.status.connected && b.status.connected; }, 30000, stats),
           "the clients did not both report connected: " + code_names(a.codes) + " / " + code_names(b.codes));
    EXPECT(attempts_of(first) == 1 && attempts_of(second) == 1, "a client needed more than one attempt");
    const HandshakeWatch watch = handshake_watch();
    EXPECT(watch.completed == 2 && watch.max_in_progress == 1,
           std::to_string(watch.completed) + " handshakes completed with up to " +
               std::to_string(watch.max_in_progress) + " at once, not 2 one at a time");
}
