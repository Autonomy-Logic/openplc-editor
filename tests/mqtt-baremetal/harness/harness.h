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

The TLS worker's thread variant calls the fakes from a second thread: every
fake and every peer function takes the harness lock, harness time is atomic,
and a test reads peers from the loop thread under a Lock.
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

/** Holds the harness lock, recursive, for its lifetime: what the fakes and the peers share with a worker thread. */
struct Lock
{
    Lock();
    ~Lock();
    Lock(const Lock &) = delete;
    Lock &operator=(const Lock &) = delete;
};

/** Marks the calling thread as the loop thread; harness_main calls it before a test runs. */
void set_loop_thread();

/** Whether the caller runs on the loop thread, the thread that started the test. */
bool on_loop_thread();

/** Passes pass() has completed since the test started. */
uint64_t passes_run();

/**
 * Waits, off the loop thread, until passes_run() reaches `target` or `real_timeout_ms` of real time pass; true when
 * it reached it.
 */
bool wait_for_passes(uint64_t target, uint32_t real_timeout_ms);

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

/** One MQTT control packet the client sent: type, flags, the bytes after the remaining length and when it arrived. */
struct Packet
{
    uint8_t type;
    uint8_t flags;
    std::vector<uint8_t> body;
    /** Harness time the peer received the whole packet, in ms. */
    uint64_t at_ms = 0;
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
    /** Answers every SUBSCRIBE with a SUBACK; false withholds it. */
    bool suback = true;
    /** SUBACK return code of every filter; -1 grants the QoS each filter asked for. */
    int suback_rc = -1;
    /** Answers every UNSUBSCRIBE with an UNSUBACK; false withholds it. */
    bool unsuback = true;
};

/** Bytes a peer sends to the client, due from `due_us` on. */
struct Chunk
{
    uint64_t due_us;
    std::vector<uint8_t> bytes;
};

/**
 * One TCP connection a peer accepted: every byte the client put on the wire (`raw`), the application bytes the peer
 * read (`received`, the same bytes unless the peer decrypts them) and the packets parsed from them.
 */
struct PeerConnection
{
    std::vector<uint8_t> raw;
    std::vector<uint8_t> received;
    std::vector<Packet> packets;
    size_t parsed = 0;
    bool closed_by_client = false;
    /** Harness time the client closed it, in ms; 0 while it did not. */
    uint64_t client_closed_ms = 0;
    /** Harness time the peer ended it (FIN or reset), in ms; 0 while it did not. */
    uint64_t peer_closed_ms = 0;
};

struct Peer;

/** What a peer that is more than plain TCP (the recording TLS server) does on top of the scripted broker. */
struct PeerLayer
{
    virtual ~PeerLayer() {}
    /** A new connection was established. */
    virtual void established(Peer &p) = 0;
    /** The client put `len` bytes on the wire. */
    virtual void wire_in(Peer &p, const uint8_t *buf, size_t len) = 0;
    /** The broker script answers `len` application bytes, due `delay_ms` from now. */
    virtual void app_out(Peer &p, const uint8_t *buf, size_t len, uint32_t delay_ms) = 0;
    /** The client read bytes the peer had sent. */
    virtual void taken(Peer &p) = 0;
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
    /** Harness time of every connect attempt that reached the peer, in ms. */
    std::vector<uint64_t> attempt_ms;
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
    /** The layer between the wire and the broker script; null for plain TCP. */
    PeerLayer *layer = nullptr;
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

/** Queues `len` application bytes from `p` to the client, due `delay_ms` from now, through its layer if it has one. */
void peer_send(Peer *p, const uint8_t *buf, size_t len, uint32_t delay_ms = 0);

/** Queues `len` bytes from `p` on the wire to the client, due `delay_ms` from now, as they are. */
void peer_send_raw(Peer *p, const uint8_t *buf, size_t len, uint32_t delay_ms = 0);

/** Hands `len` application bytes the layer of `p` read to the broker script of its current connection. */
void peer_app_in(Peer *p, const uint8_t *buf, size_t len);

/** `p` ends its current connection now, as a reset. */
void peer_reset(Peer *p);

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
    void set_client_key(const char *name);
    void set_tls(bool tls);
    void set_ca_cert(const char *name);
    void set_port(uint16_t port);
    /** One scan of the block. */
    void scan();
};

/** One publish or unsubscribe job: the code its start returned, its handle and what openplc_mqtt_job_poll() last reported. */
struct MqttJob
{
    openplc_mqtt_err started = OPENPLC_MQTT_ERR_OK;
    uint16_t job = 0;
    uint8_t slot = 0;
    openplc_mqtt_job_status status;
    /** Every job state seen, in order, each change once: 'B' busy, 'D' done, 'E' error. */
    std::string states;
    /** Every error code reported, in order, each change once. */
    std::vector<openplc_mqtt_err> codes;

    MqttJob();
    /** One scan of the block while its request stays TRUE. */
    void scan();
};

/** One MQTT_PUBLISH job. */
struct MqttPublish : MqttJob
{
    /** The rising edge of the request: starts the job on the client's slot. */
    void start(const MqttClient &client, const char *topic, const std::string &payload, uint8_t qos, bool retain);
};

/** One MQTT_UNSUBSCRIBE job. */
struct MqttUnsubscribe : MqttJob
{
    /** The rising edge of the request: starts the job on the client's slot. */
    void start(const MqttClient &client, const std::string &filter);
};

/** One message a subscription handed over. */
struct Message
{
    std::string topic;
    std::string payload;
};

/**
 * One MQTT_SUBSCRIBE: the code subscribe_start returned, its handle, what openplc_mqtt_subscription_poll() last
 * reported and the messages handed over, read with buffers of the block's sizes (MQTT_STRING_LEN, MQTT_MAX_PAYLOAD + 1).
 */
struct MqttSubscribe
{
    openplc_mqtt_err started = OPENPLC_MQTT_ERR_OK;
    uint8_t sub = 0;
    uint8_t slot = 0;
    openplc_mqtt_subscription_status status;
    /** What the last subscription poll returned. */
    openplc_mqtt_err returned = OPENPLC_MQTT_ERR_OK;
    /** Every error code reported by a poll or a pop, in order, each change once. */
    std::vector<openplc_mqtt_err> codes;
    /** RECEIVED of the last scan. */
    bool received = false;
    /** Every message handed over, in order. */
    std::vector<Message> messages;

    MqttSubscribe();
    /** The rising edge of the request: starts the subscription on the client's slot. */
    void start(const MqttClient &client, const std::string &filter, uint8_t qos);
    /** One scan as the block runs it: polls the subscription and, while it is subscribed and `read` holds, pops one message. */
    void scan(bool read = true);
    /** One receive_pop with the block's buffers, whatever the subscription reports; returns what receive_pop returned. */
    int pop(Message &out);
};

/** Runs passes with `client` enabled until it reports connected or `max_ms` of harness time pass; true when it did. */
bool connect(MqttClient &client, uint32_t max_ms = 60000);

/**
 * Starts `sub` on `filter` at `qos` through `client` and runs passes, `client` scanned, until it reports subscribed or
 * `max_ms` of harness time pass; true when it did.
 */
bool subscribe(MqttClient &client, MqttSubscribe &sub, const std::string &filter, uint8_t qos, uint32_t max_ms = 5000);

/** Fields of a SUBSCRIBE or an UNSUBSCRIBE packet: its packet identifier, its filters and, for SUBSCRIBE, their QoS. */
struct SubscribeInfo
{
    bool valid = false;
    uint16_t packet_id = 0;
    std::vector<std::string> filters;
    std::vector<uint8_t> qos;
};

/** Parses the SUBSCRIBE (type 8) or UNSUBSCRIBE (type 10) `packet`. */
SubscribeInfo parse_subscribe(const Packet &packet);

/** The packets of type `type` connection number `connection` (1 = the first) of `p` carried. */
std::vector<Packet> packets_on(const Peer &p, size_t connection, uint8_t type);

/** Whether a SUBSCRIBE on connection number `connection` (1 = the first) of `p` carried `filter`. */
bool subscribed_on(const Peer &p, size_t connection, const std::string &filter);

/** Whether an UNSUBSCRIBE on connection number `connection` (1 = the first) of `p` carried `filter`. */
bool unsubscribed_on(const Peer &p, size_t connection, const std::string &filter);

/**
 * Harness time, in ms, the first packet of type `type` (8 SUBSCRIBE, 10 UNSUBSCRIBE) naming `filter` reached `p` on
 * connection number `connection`; 0 when none did.
 */
uint64_t filter_sent_ms(const Peer &p, size_t connection, uint8_t type, const std::string &filter);

/** An MQTT 3.1.1 PUBLISH as a broker sends it; the packet identifier is written for QoS 1 and 2 only. */
std::vector<uint8_t> encode_publish(const std::string &topic, const std::string &payload, uint8_t qos = 0,
                                    uint16_t packet_id = 0, bool dup = false);

/** Queues a PUBLISH from `p` to the client on its current connection. */
void broker_publish(Peer &p, const std::string &topic, const std::string &payload, uint8_t qos = 0,
                    uint16_t packet_id = 0);

/** Queues `bytes` from `p` to the client on its current connection, as they are. */
void broker_raw(Peer &p, const std::vector<uint8_t> &bytes);

/** Whether the client acknowledged packet `packet_id` with a PUBACK on connection number `connection` of `p`. */
bool pubacked(const Peer &p, size_t connection, uint16_t packet_id);

/** A malformed packet a broker may send once the connection is accepted; each PUBLISH is on plant/line1/cmd. */
enum Violation
{
    BOTH_QOS_BITS,
    TOPIC_LENGTH_PAST_PACKET,
    FIVE_BYTE_REMAINING_LENGTH,
    WILDCARD_IN_TOPIC,
    SECOND_CONNACK,
    QOS2_PUBLISH,
    DUP_ON_QOS0_PUBLISH,
    WRONG_TYPE_FOR_STATE
};

/** The bytes of `violation`. */
std::vector<uint8_t> violation_bytes(Violation violation);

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
