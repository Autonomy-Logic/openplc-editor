// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
harness.h - host harness of the bare-metal MQTT client

The real firmware units (baremetal_net.cpp, the MQTT client, its stream and
coreMQTT, the Modbus TCP master) run on a computer against fake network
libraries. Every fake talks to scripted peers declared here, so a test says
what the broker or the Modbus slave does and reads back what the firmware did:
the bytes it sent, the connection attempts and closes of each pass, and how
long each pass held the loop, in harness time.
*/

#ifndef MQTT_BM_HARNESS_H
#define MQTT_BM_HARNESS_H

#include <stddef.h>
#include <stdint.h>

#include <deque>
#include <functional>
#include <string>
#include <vector>

#include "openplc_mqtt.h"

namespace harness {

/** Length of one PLC scan in harness time, in ms. */
const uint32_t SCAN_MS = 20;

/** Harness time in microseconds; only the harness and the fakes move it. */
uint64_t now_us();

/** Harness time in ms. */
uint64_t now_ms();

/** Moves harness time forward, as a call that blocks the loop would. */
void advance_ms(uint32_t ms);

/** PLC state the stand-in runtime_get_plc_state() reports; PLC_STATE_RUNNING by default. */
extern uint8_t plc_state;

/** Every byte written to the fake Serial since the test started. */
extern std::string serial_output;

/** Host-name lookups the firmware asked a fake library for. */
extern uint32_t name_lookups;

/** How a peer answers a TCP connect. */
enum ConnectMode
{
    ACCEPT,
    REFUSE,
    PENDING
};

/** One MQTT control packet the client sent: type, flags and the bytes after the remaining length. */
struct Packet
{
    uint8_t type;
    uint8_t flags;
    std::vector<uint8_t> body;
};

/** How the scripted broker answers; the defaults are a broker that accepts everything at once. */
struct BrokerScript
{
    /** CONNACK return code, or -1 to never answer CONNECT. */
    int connack_rc = 0;
    uint32_t connack_delay_ms = 0;
    bool puback = true;
    uint32_t puback_delay_ms = 0;
    bool pingresp = true;
    /** Closes connection number `close_connection` (1 = the first) this long after its CONNACK; -1 never. */
    int32_t close_after_connack_ms = -1;
    uint32_t close_connection = 1;
    /** Closes the connection, unanswered, when a PUBLISH arrives on connection number `drop_connection`. */
    bool drop_on_publish = false;
    uint32_t drop_connection = 1;
};

/** Bytes a peer sends to the client, due from `due_us` on. */
struct Chunk
{
    uint64_t due_us;
    std::vector<uint8_t> bytes;
};

/** One TCP connection a peer accepted: what the client sent on it and the packets parsed from it. */
struct PeerConnection
{
    std::vector<uint8_t> received;
    std::vector<Packet> packets;
    size_t parsed = 0;
    bool closed_by_client = false;
};

/** One scripted TCP endpoint: a broker (with a script) or a silent Modbus slave. */
struct Peer
{
    uint8_t ip[4];
    uint16_t port;
    ConnectMode mode = ACCEPT;
    /** How long a PENDING connect takes to complete, in ms. */
    uint32_t connect_ms = 0;
    /** Refuses this many attempts before `mode` applies. */
    uint32_t refuse_first = 0;
    /** When the peer stops accepting: from this harness time on every attempt is refused; 0 never. */
    uint64_t refuse_from_us = 0;
    /** When the peer starts accepting: before this harness time every attempt is refused; 0 always accepts. */
    uint64_t accept_from_us = 0;
    bool is_broker = false;
    BrokerScript script;
    uint32_t attempts = 0;
    bool open = false;
    bool established = false;
    uint64_t established_at_us = 0;
    /** Harness time the peer ends the stream (FIN or reset); 0 when it does not. */
    uint64_t close_at_us = 0;
    /** Bytes the network takes from the client before it must wait; SIZE_MAX is unbounded. */
    size_t tx_room = SIZE_MAX;
    /** Value tx_room is set back to at the start of every pass; SIZE_MAX leaves it as it is. */
    size_t tx_room_per_pass = SIZE_MAX;
    std::deque<Chunk> to_client;
    std::vector<PeerConnection> connections;
};

/** Declares a peer at `a.b.c.d:port`; the same address returns the same peer. */
Peer &peer(uint8_t a, uint8_t b, uint8_t c, uint8_t d, uint16_t port);

/** Declares the MQTT broker at `a.b.c.d:port` with `script`. */
Peer &broker(uint8_t a, uint8_t b, uint8_t c, uint8_t d, uint16_t port, const BrokerScript &script = BrokerScript());

/** The peer at `ip:port`, or nullptr when nothing listens there. */
Peer *peer_at(const uint8_t ip[4], uint16_t port);

/** Outcome of a connect, as the peer sees it. */
struct ConnectOutcome
{
    bool refused;
    /** Time from the attempt until the connection is established, in ms; 0 is at once. */
    uint32_t after_ms;
};

/** A connect attempt reaches `p` (nullptr: nobody listens): counts it and says how the peer answers. */
ConnectOutcome peer_attempt(Peer *p);

/** The connect to `p` completed: a new connection starts. */
void peer_established(Peer *p);

/** The client sent `len` bytes to `p`. */
void peer_receive(Peer *p, const uint8_t *buf, size_t len);

/** Bytes `p` has sent that are due now. */
size_t peer_due(const Peer *p);

/** Moves up to `cap` due bytes of `p` into `buf`; returns the count. */
size_t peer_take(Peer *p, uint8_t *buf, size_t cap);

/** Whether `p` has ended the stream (FIN or reset), whatever it sent before is still readable. */
bool peer_closed(const Peer *p);

/** Whether `p` has ended the stream and nothing it sent is left to read. */
bool peer_eof(const Peer *p);

/** The client closed its connection to `p`. */
void peer_client_closed(Peer *p);

/** Queues `len` bytes from `p` to the client, due `delay_ms` from now. */
void peer_send(Peer *p, const uint8_t *buf, size_t len, uint32_t delay_ms = 0);

/** A connection attempt left the device (a fake library started a connect). */
void note_attempt();

/** A connection the device held was closed by the device. */
void note_close();

/** What one pass did. */
struct PassLog
{
    uint32_t hold_ms;
    uint32_t attempts;
    bool attempt_after_close;
};

/** Figures over many passes. */
struct Stats
{
    uint32_t passes = 0;
    uint32_t max_hold_ms = 0;
    uint32_t max_attempts = 0;
    uint32_t attempts_after_close = 0;
    void add(const PassLog &log);
};

/**
 * Runs one pass as loop() does: bm_net::pass_begin(), the Modbus master's commit, `scan` (the PLC program calling the
 * blocks) while the PLC runs, the master's sample and task, and mqtt_task() with one scan of slack. The hold is the
 * harness time the pass itself took; the clock then moves one scan.
 */
PassLog pass(const std::function<void()> &scan);

/** Runs `count` passes of `scan` and adds them to `stats`. */
void passes(uint32_t count, const std::function<void()> &scan, Stats &stats);

/**
 * Runs passes of `scan` until `done()` holds after one, or `max_ms` of harness time pass, adding them to `stats`;
 * true when done.
 */
bool run_until(const std::function<void()> &scan, const std::function<bool()> &done, uint32_t max_ms, Stats &stats);

/** Runs passes of `scan` for `ms` of harness time, adding them to `stats`. */
void run_for(const std::function<void()> &scan, uint32_t ms, Stats &stats);

/** MQTT_CLIENT as the program calls it: its slot, its inputs and what openplc_mqtt_client_poll() last reported. */
struct MqttClient
{
    uint8_t slot = 0;
    bool enable = false;
    openplc_mqtt_client_config cfg;
    openplc_mqtt_client_status status;
    openplc_mqtt_err returned = OPENPLC_MQTT_ERR_OK;
    /** Every error code reported while enabled, in order, each change once. */
    std::vector<openplc_mqtt_err> codes;
    bool ever_connected = false;

    MqttClient();
    void set_broker(const char *broker);
    void set_credentials(const char *user, const char *password);
    void set_client_cert(const char *name);
    void set_tls(bool tls);
    /** One scan of the block. */
    void scan();
};

/** One MQTT_PUBLISH job: the code publish_start returned, its handle and what openplc_mqtt_job_poll() last reported. */
struct MqttPublish
{
    openplc_mqtt_err started = OPENPLC_MQTT_ERR_OK;
    uint16_t job = 0;
    uint8_t slot = 0;
    openplc_mqtt_job_status status;
    /** Every job state seen, in order, each change once: 'B' busy, 'D' done, 'E' error. */
    std::string states;
    /** Every error code reported, in order, each change once. */
    std::vector<openplc_mqtt_err> codes;

    MqttPublish();
    /** The rising edge of the request: starts the job on the client's slot. */
    void start(const MqttClient &client, const char *topic, const std::string &payload, uint8_t qos, bool retain);
    /** One scan of the block while its request stays TRUE. */
    void scan();
};

/** Runs passes with `client` enabled until it reports connected or `max_ms` of harness time pass; true when it did. */
bool connect(MqttClient &client, uint32_t max_ms = 60000);

/** The PUBLISH packets connection number `connection` (1 = the first) of `p` carried. */
std::vector<Packet> publishes(const Peer &p, size_t connection);

/** Every packet of type `type` any connection of `p` carried. */
std::vector<Packet> packets_of(const Peer &p, uint8_t type);

/** Fields of an MQTT 3.1.1 CONNECT packet. */
struct ConnectInfo
{
    bool valid = false;
    std::string protocol;
    uint8_t level = 0;
    bool clean_session = false;
    bool will = false;
    bool has_username = false;
    bool has_password = false;
    uint16_t keep_alive_s = 0;
    std::string client_id;
    std::string username;
    std::string password;
};

/** Parses the CONNECT `packet`. */
ConnectInfo parse_connect(const Packet &packet);

/** Fields of a PUBLISH packet. */
struct PublishInfo
{
    uint8_t qos = 0;
    bool retain = false;
    bool dup = false;
    std::string topic;
    uint16_t packet_id = 0;
    std::string payload;
};

/** Parses the PUBLISH `packet`. */
PublishInfo parse_publish(const Packet &packet);

/** Registers a test under `name`. */
struct Registrar
{
    Registrar(const char *name, void (*fn)());
};

/** Marks the running test failed with a message. */
void fail(const char *file, int line, const std::string &message);

/** Whether the running test has failed. */
bool failed();

/** `code` as its C name, for messages. */
const char *code_name(openplc_mqtt_err code);

/** The codes as C names, comma separated. */
std::string code_names(const std::vector<openplc_mqtt_err> &codes);

/** Whether `codes` contains `code`. */
bool reported(const std::vector<openplc_mqtt_err> &codes, openplc_mqtt_err code);

}

/** Defines and registers the test `name`. */
#define HARNESS_TEST(name)                                                                                             \
    static void name();                                                                                                \
    static harness::Registrar name##_registrar(#name, name);                                                           \
    static void name()

/** Defines and registers row `row` of the parametrised test `name`; it runs alone as "name[row]". */
#define HARNESS_ROW(name, row)                                                                                         \
    static void name##__##row();                                                                                       \
    static harness::Registrar name##__##row##_registrar(#name "[" #row "]", name##__##row);                            \
    static void name##__##row()

/** Fails the test with `message` and returns from it when `cond` is false. */
#define EXPECT(cond, message)                                                                                          \
    do                                                                                                                 \
    {                                                                                                                  \
        if (!(cond))                                                                                                   \
        {                                                                                                              \
            harness::fail(__FILE__, __LINE__, std::string(#cond) + ": " + (message));                                  \
            return;                                                                                                    \
        }                                                                                                              \
    } while (0)

#endif
