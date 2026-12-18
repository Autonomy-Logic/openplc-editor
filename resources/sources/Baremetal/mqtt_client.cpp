// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®

#include "mqtt_client.h"

#if MQTT_ENABLED

#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#include <Arduino.h>

#include "bm_stream.h"
#include "bm_tls.h"
#include "core_mqtt_serializer.h"
#include "modbus_master_util.h"
#include "mqtt_log.h"
#include "openplc.h"
#include "openplc_mqtt.h"

#if MQTT_MAX_SUBSCRIPTIONS > 16
#error "mqtt_client: MQTT_MAX_SUBSCRIPTIONS is over the 16 subscriptions a handle can name"
#endif

namespace {

/** Publish and unsubscribe jobs one connection holds, in flight or finished and still readable. */
const uint8_t JOBS_PER_CONNECTION = 4;

/** Bits of a job handle that hold the job's index in its connection. */
const uint8_t JOB_INDEX_BITS = 2;

/** Bits of a subscription handle that hold the subscription's index in its connection. */
const uint8_t SUB_INDEX_BITS = 4;

/** A QoS 1 publish, a subscribe, an unsubscribe or a PINGREQ not acknowledged within this ends with a timeout. */
const uint32_t ACK_TIMEOUT_MS = 10000u;

/** Delay before the first attempt after a failed or lost connection while enabled. */
const uint32_t RETRY_FIRST_MS = 1000u;

/** Times the retry delay doubles after the first: 1, 2, 4, 8 and 16 s. */
const uint8_t RETRY_DOUBLINGS = 4;

/** Delay between attempts once the doublings are spent. */
const uint32_t RETRY_STEADY_MS = 30000u;

/** Keep-alive when the block gives none. */
const uint32_t DEFAULT_KEEP_ALIVE_MS = 30000u;

/** Connect timeout, CONNACK included, when the block gives none. */
const uint32_t DEFAULT_CONNECT_TIMEOUT_MS = 10000u;

/** Broker port when the block gives none. */
const uint16_t DEFAULT_PORT = 1883u;

/** Length of a generated client ID: "openplc", the 12 hex digits of the MAC and 2 of the slot number. */
const size_t GENERATED_ID_LEN = 21;

/** Longest client ID a CONNECT carries: the block's, or a generated one. */
const size_t CLIENT_ID_CAP = MQTT_STRING_LEN > GENERATED_ID_LEN ? MQTT_STRING_LEN : GENERATED_ID_LEN;

/** Room a publish leaves in the outgoing buffer, so PINGREQ and DISCONNECT always fit. */
const size_t CONTROL_RESERVE = 16;

/** Longest CONNECT: fixed and variable headers, client ID, will topic and payload, username and password. */
const size_t CONNECT_MAX = 5 + 10 + (2 + CLIENT_ID_CAP) + 3 * (2 + MQTT_STRING_LEN) + 2 + MQTT_MAX_PAYLOAD;

/** Longest PUBLISH: fixed header, topic, packet identifier and payload. */
const size_t PUBLISH_MAX = 5 + 2 + MQTT_STRING_LEN + 2 + MQTT_MAX_PAYLOAD;

/** Bytes queued for the stream per connection. */
const size_t OUT_BYTES = CONNECT_MAX > PUBLISH_MAX + CONTROL_RESERVE ? CONNECT_MAX : PUBLISH_MAX + CONTROL_RESERVE;

/** Bytes of incoming packets buffered per connection. */
const size_t IN_BYTES = MQTT_IN_BUFFER_BYTES;

/** Reads of the stream close_session() makes after DISCONNECT, discarding what they get. */
const uint8_t CLOSE_DRAIN_READS = 4;

/** Bytes of a PUBACK. */
const size_t PUBACK_BYTES = 4;

/** State of a connection slot. */
enum SlotState : uint8_t
{
    SLOT_FREE,
    SLOT_ACTIVE,
    SLOT_CLOSING
};

/** Where an active connection is in its life. */
enum Phase : uint8_t
{
    PHASE_WAIT_RETRY,
    PHASE_TCP_CONNECTING,
    PHASE_MQTT_CONNECTING,
    PHASE_CONNECTED,
    PHASE_CONFIG_ERROR
};

/** State of a publish or unsubscribe job. */
enum JobState : uint8_t
{
    JOB_FREE,
    JOB_QUEUED,
    JOB_SENT,
    JOB_DONE,
    JOB_FAILED
};

/** What a job does. */
enum JobKind : uint8_t
{
    JOB_PUBLISH,
    JOB_UNSUBSCRIBE
};

/** State of a subscription. QUEUED and SENT are the program's request; RESTORE and RESTORE_SENT an active
 *  subscription waiting to be subscribed again after a reconnection; ENDED keeps its last error readable. */
enum SubState : uint8_t
{
    SUB_FREE,
    SUB_QUEUED,
    SUB_SENT,
    SUB_ACTIVE,
    SUB_RESTORE,
    SUB_RESTORE_SENT,
    SUB_ENDED
};

/** Result of reading and handling incoming packets. */
enum ReadResult : uint8_t
{
    READ_OK,
    READ_LOST,
    READ_VIOLATION
};

/** Result of handling the packet at the start of the incoming buffer. */
enum PacketResult : uint8_t
{
    PACKET_DONE,
    PACKET_PARTIAL,
    PACKET_WAIT,
    PACKET_STALL,
    PACKET_VIOLATION
};

/** One publish or unsubscribe job, an unsubscribe's filter in `topic`. The handle changes on every start, so a stale
 *  handle never reads it. `end_read` is set once job_poll answered its end for the current handle. */
struct Job
{
    JobState state;
    JobKind kind;
    uint16_t handle;
    uint16_t generation;
    openplc_mqtt_err error_code;
    bool end_read;
    uint32_t order;
    uint32_t finished_seq;
    uint32_t start_ms;
    uint8_t qos;
    bool retain;
    uint16_t packet_id;
    uint32_t flush_mark;
    uint16_t topic_len;
    size_t payload_len;
    char topic[MQTT_STRING_LEN];
    uint8_t payload[MQTT_MAX_PAYLOAD];
};

/** One received message waiting in a subscription's queue. */
struct Message
{
    uint16_t topic_len;
    uint16_t payload_len;
    char topic[MQTT_STRING_LEN];
    uint8_t payload[MQTT_MAX_PAYLOAD];
};

/** One subscription with its queue of MQTT_QUEUE_DEPTH messages. The handle changes on every start, so a stale
 *  handle never reads it. */
struct Sub
{
    SubState state;
    uint8_t handle;
    uint8_t generation;
    uint8_t qos;
    openplc_mqtt_err last_error;
    uint32_t lost_count;
    uint16_t filter_len;
    uint16_t packet_id;
    uint32_t order;
    uint32_t finished_seq;
    uint32_t start_ms;
    char filter[MQTT_STRING_LEN];
    uint8_t head;
    uint8_t count;
    Message queue[MQTT_QUEUE_DEPTH];
};

/** The configuration taken on the rising edge of enable. */
struct Config
{
    uint8_t broker[4];
    uint16_t port;
    char client_id[MQTT_STRING_LEN];
    uint16_t client_id_len;
    char username[MQTT_STRING_LEN];
    uint16_t username_len;
    char password[MQTT_STRING_LEN];
    uint16_t password_len;
    char will_topic[MQTT_STRING_LEN];
    uint16_t will_topic_len;
    uint8_t will_payload[MQTT_MAX_PAYLOAD];
    size_t will_payload_len;
    uint8_t will_qos;
    bool will_retain;
    uint16_t keep_alive_s;
    uint32_t connect_timeout_ms;
    /** The connection uses TLS, trusting the project certificate CA_CERT names. */
    bool tls;
};

/** One connection slot: what the program sees, its jobs and its session with the broker. */
struct Conn
{
    Conn() : state(SLOT_FREE), phase(PHASE_WAIT_RETRY), outbox(out, sizeof out) {}

    SlotState state;
    Phase phase;
    bool connected;
    bool connecting;
    openplc_mqtt_err error_code;
    openplc_mqtt_err logged_error;
    uint32_t next_order;
    uint32_t finished_seq;
    Job jobs[JOBS_PER_CONNECTION];
    Sub subs[MQTT_MAX_SUBSCRIPTIONS];
    Config cfg;
    uint32_t attempt_deadline_ms;
    uint32_t retry_at_ms;
    uint8_t retry_count;
    uint32_t last_tx_ms;
    uint32_t ping_sent_ms;
    bool ping_pending;
    uint16_t next_packet_id;
    char generated_id[GENERATED_ID_LEN + 1];
    uint8_t out[OUT_BYTES];
    bm_stream::Outbox outbox;
    uint8_t in[IN_BYTES];
    size_t in_len;
    /** Bytes of a PUBLISH larger than `in` still to drop as they arrive. */
    size_t in_skip;
    /** Whether a packet identifier follows the dropped topic of such a PUBLISH, to acknowledge. */
    bool in_skip_id;
    /** Bytes to drop after that packet identifier. */
    size_t in_skip_tail;
};

/** Every connection slot; slot number n is g_conns[n - 1]. */
Conn g_conns[MQTT_MAX_CONNECTIONS];

/** The program's slot number of `c`. */
uint8_t number_of(const Conn& c)
{
    return (uint8_t)(&c - g_conns + 1);
}

/** The stream of `c`: its TLS transport when its configuration asks for TLS, else its plain one. */
bm_stream::Transport& stream_of(const Conn& c)
{
#if BM_TLS_ENABLED
    if (c.cfg.tls)
        return bm_tls::transport((uint8_t)(&c - g_conns));
#endif
    return bm_stream::plain((uint8_t)(&c - g_conns));
}

/** The slot behind a program's slot number, or NULL for 0 and out-of-range numbers. */
Conn* slot_conn(uint8_t slot)
{
    if (slot == 0 || slot > MQTT_MAX_CONNECTIONS)
        return NULL;
    return &g_conns[slot - 1u];
}

/** Whether an optional string input is set: a pointer and a length above 0. */
bool given(const void* text, size_t len)
{
    return text != NULL && len > 0;
}

/** Copies an optional string input of at most `cap` bytes; a NULL pointer or zero length is unset. */
openplc_mqtt_err copy_text(char* dst, size_t cap, uint16_t* dst_len, const char* src, size_t len)
{
    *dst_len = 0;
    if (!given(src, len))
        return OPENPLC_MQTT_ERR_OK;
    if (len > cap)
        return OPENPLC_MQTT_ERR_TOO_LONG;
    if (memchr(src, '\0', len) != NULL)
        return OPENPLC_MQTT_ERR_INVALID_INPUT;
    memcpy(dst, src, len);
    *dst_len = (uint16_t)len;
    return OPENPLC_MQTT_ERR_OK;
}

/** Reads `text` as a dotted-decimal IPv4 address, four numbers of 0 to 255, into `ip`. */
bool parse_ipv4(const char* text, size_t len, uint8_t ip[4])
{
    size_t at = 0;
    for (uint8_t part = 0; part < 4; part++)
    {
        if (part > 0)
        {
            if (at >= len || text[at] != '.')
                return false;
            at++;
        }
        uint16_t value = 0;
        uint8_t digits = 0;
        while (at < len && text[at] >= '0' && text[at] <= '9' && digits < 3)
        {
            value = (uint16_t)(value * 10u + (uint16_t)(text[at] - '0'));
            digits++;
            at++;
        }
        if (digits == 0 || value > 255u)
            return false;
        ip[part] = (uint8_t)value;
    }
    return at == len;
}

/** Whether `text` holds a wildcard, + or #. */
bool has_wildcard(const char* text, size_t len)
{
    return memchr(text, '+', len) != NULL || memchr(text, '#', len) != NULL;
}

/** Whether `topic` is a topic name: at least one byte, no NUL and no wildcard. */
bool topic_name_valid(const char* topic, size_t len)
{
    if (!given(topic, len))
        return false;
    return memchr(topic, '\0', len) == NULL && !has_wildcard(topic, len);
}

/** Whether `filter` is a topic filter: at least one byte, no NUL, + alone in its level and # alone in the last. */
bool topic_filter_valid(const char* filter, size_t len)
{
    if (!given(filter, len))
        return false;
    for (size_t i = 0; i < len; i++)
    {
        const char ch = filter[i];
        const bool level_start = i == 0 || filter[i - 1] == '/';
        const bool level_ends = i + 1 == len || filter[i + 1] == '/';
        if (ch == '\0')
            return false;
        if (ch == '+' && (!level_start || !level_ends))
            return false;
        if (ch == '#' && (!level_start || i + 1 != len))
            return false;
    }
    return true;
}

/** End of the level of `text` that starts at `from`: the index of the next '/', or `len`. */
size_t level_end(const char* text, size_t len, size_t from)
{
    while (from < len && text[from] != '/')
        from++;
    return from;
}

/** Whether the valid filter `filter` matches the topic name `topic`, level by level; a wildcard first level never
 *  matches a topic starting with $. */
bool topic_matches(const char* filter, size_t filter_len, const char* topic, size_t topic_len)
{
    if (filter_len == 0 || topic_len == 0)
        return false;
    if (topic[0] == '$' && (filter[0] == '+' || filter[0] == '#'))
        return false;
    size_t fi = 0;
    size_t ti = 0;
    for (;;)
    {
        if (filter[fi] == '#')
            return true;
        const size_t fe = level_end(filter, filter_len, fi);
        const size_t te = level_end(topic, topic_len, ti);
        const bool plus = fe - fi == 1 && filter[fi] == '+';
        const bool equals = fe - fi == te - ti && memcmp(filter + fi, topic + ti, fe - fi) == 0;
        if (!plus && !equals)
            return false;
        if (te == topic_len)
            return fe == filter_len || (fe + 2 == filter_len && filter[fe + 1] == '#');
        if (fe == filter_len)
            return false;
        fi = fe + 1;
        ti = te + 1;
    }
}

/** Wipes the credentials of a configuration. */
void wipe_credentials(Config& cfg)
{
    memset(cfg.username, 0, sizeof cfg.username);
    memset(cfg.password, 0, sizeof cfg.password);
    cfg.username_len = 0;
    cfg.password_len = 0;
}

/** Checks the block's configuration and takes it into `out`; the first problem found, or OK. Client certificates,
 *  TLS (refused without MQTT_TLS_ENABLED; with it, an empty CA_CERT is CERT_INVALID and a long one TOO_LONG) and host
 *  names are checked first, in that order. */
openplc_mqtt_err snapshot_config(Config& out, const openplc_mqtt_client_config* cfg)
{
    wipe_credentials(out);
    out.client_id_len = 0;
    out.will_topic_len = 0;
    out.will_payload_len = 0;
    out.tls = false;
    if (cfg == NULL)
        return OPENPLC_MQTT_ERR_INVALID_INPUT;
    if (given(cfg->client_cert_name, cfg->client_cert_name_len) || given(cfg->client_key, cfg->client_key_len))
        return OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET;
    if (cfg->tls)
    {
#if BM_TLS_ENABLED
        if (!given(cfg->ca_cert_name, cfg->ca_cert_name_len))
            return OPENPLC_MQTT_ERR_CERT_INVALID;
        if (cfg->ca_cert_name_len > MQTT_STRING_LEN)
            return OPENPLC_MQTT_ERR_TOO_LONG;
#else
        return OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET;
#endif
    }
    if (!given(cfg->broker, cfg->broker_len))
        return OPENPLC_MQTT_ERR_INVALID_INPUT;
    if (cfg->broker_len > MQTT_STRING_LEN)
        return OPENPLC_MQTT_ERR_TOO_LONG;
    if (!parse_ipv4(cfg->broker, cfg->broker_len, out.broker))
        return OPENPLC_MQTT_ERR_HOST_NAME_NOT_SUPPORTED;
    out.port = cfg->port != 0 ? cfg->port : DEFAULT_PORT;

    openplc_mqtt_err err =
        copy_text(out.client_id, sizeof out.client_id, &out.client_id_len, cfg->client_id, cfg->client_id_len);
    if (err == OPENPLC_MQTT_ERR_OK)
        err = copy_text(out.username, sizeof out.username, &out.username_len, cfg->username, cfg->username_len);
    if (err == OPENPLC_MQTT_ERR_OK)
        err = copy_text(out.password, sizeof out.password, &out.password_len, cfg->password, cfg->password_len);
    if (err == OPENPLC_MQTT_ERR_OK && out.password_len > 0 && out.username_len == 0)
        err = OPENPLC_MQTT_ERR_INVALID_INPUT;
    if (err == OPENPLC_MQTT_ERR_OK)
        err = copy_text(out.will_topic, sizeof out.will_topic, &out.will_topic_len, cfg->will_topic,
                        cfg->will_topic_len);
    if (err == OPENPLC_MQTT_ERR_OK && out.will_topic_len > 0)
    {
        if (!topic_name_valid(out.will_topic, out.will_topic_len) || cfg->will_qos > 1u ||
            (cfg->will_payload == NULL && cfg->will_payload_len > 0))
            err = OPENPLC_MQTT_ERR_INVALID_INPUT;
        else if (cfg->will_payload_len > MQTT_MAX_PAYLOAD)
            err = OPENPLC_MQTT_ERR_TOO_LONG;
    }
    if (err != OPENPLC_MQTT_ERR_OK)
    {
        wipe_credentials(out);
        return err;
    }
    out.will_payload_len = out.will_topic_len > 0 ? cfg->will_payload_len : 0;
    if (out.will_payload_len > 0)
        memcpy(out.will_payload, cfg->will_payload, out.will_payload_len);
    out.will_qos = cfg->will_qos;
    out.will_retain = cfg->will_retain;
    const uint32_t keep_alive_ms = cfg->keep_alive_ms != 0 ? cfg->keep_alive_ms : DEFAULT_KEEP_ALIVE_MS;
    const uint32_t keep_alive_s = keep_alive_ms / 1000u + (keep_alive_ms % 1000u != 0 ? 1u : 0u);
    out.keep_alive_s = keep_alive_s > 65535u ? 65535u : (uint16_t)keep_alive_s;
    out.connect_timeout_ms = cfg->connect_timeout_ms != 0 ? cfg->connect_timeout_ms : DEFAULT_CONNECT_TIMEOUT_MS;
    out.tls = cfg->tls;
    return OPENPLC_MQTT_ERR_OK;
}

#if MQTT_DEBUG_LOG
/** Short text of an error code for log lines. */
const char* describe(openplc_mqtt_err code)
{
    switch (code)
    {
        case OPENPLC_MQTT_ERR_BROKER_UNREACHABLE:
            return "broker unreachable";
        case OPENPLC_MQTT_ERR_AUTH_REFUSED:
            return "authentication refused";
        case OPENPLC_MQTT_ERR_CONNECT_REFUSED:
            return "connection refused by the broker";
        case OPENPLC_MQTT_ERR_CONNECTION_LOST:
            return "connection lost";
        case OPENPLC_MQTT_ERR_PROTOCOL_VIOLATION:
            return "protocol violation by the broker";
        case OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET:
            return "not supported on this target";
        case OPENPLC_MQTT_ERR_HOST_NAME_NOT_SUPPORTED:
            return "host name not supported";
        case OPENPLC_MQTT_ERR_TOO_LONG:
            return "an input is too long";
        case OPENPLC_MQTT_ERR_INVALID_INPUT:
            return "invalid input";
        default:
            return "error";
    }
}
#endif

/** Writes "openplc", the MAC in hex and the slot number in hex as the client ID of `c`. */
void generate_client_id(Conn& c)
{
    static const char hex[] = "0123456789ABCDEF";
    uint8_t mac[6];
    bm_stream::device_mac(mac);
    memcpy(c.generated_id, "openplc", 7);
    for (uint8_t i = 0; i < 6; i++)
    {
        c.generated_id[7 + 2 * i] = hex[mac[i] >> 4];
        c.generated_id[8 + 2 * i] = hex[mac[i] & 0x0F];
    }
    const uint8_t number = number_of(c);
    c.generated_id[19] = hex[number >> 4];
    c.generated_id[20] = hex[number & 0x0F];
    c.generated_id[GENERATED_ID_LEN] = '\0';
}

/** Ends a job: DONE, or FAILED with `code`, readable by job_poll until the job is taken again. */
void finish_job(Conn& c, Job& j, JobState state, openplc_mqtt_err code)
{
    j.finished_seq = ++c.finished_seq;
    j.error_code = code;
    j.state = state;
}

/** Ends every queued or sent job with `code`; jobs already ended keep their result. */
void fail_pending_jobs(Conn& c, openplc_mqtt_err code)
{
    for (uint8_t i = 0; i < JOBS_PER_CONNECTION; i++)
    {
        Job& j = c.jobs[i];
        if (j.state == JOB_QUEUED || j.state == JOB_SENT)
            finish_job(c, j, JOB_FAILED, code);
    }
}

/** Drops the jobs of the slot's previous use, so their handles answer CONNECTION_LOST from now on. */
void reset_jobs(Conn& c)
{
    for (uint8_t i = 0; i < JOBS_PER_CONNECTION; i++)
    {
        c.jobs[i].handle = 0;
        c.jobs[i].state = JOB_FREE;
    }
}

/** Ends a subscription and empties its queue; `code` OK keeps the last error it had. */
void end_sub(Conn& c, Sub& s, openplc_mqtt_err code)
{
    s.finished_seq = ++c.finished_seq;
    s.head = 0;
    s.count = 0;
    if (code != OPENPLC_MQTT_ERR_OK)
        s.last_error = code;
    s.state = SUB_ENDED;
}

/** Drops the subscriptions of the slot's previous use, so their handles answer CONNECTION_LOST from now on. */
void reset_subs(Conn& c)
{
    for (uint8_t i = 0; i < MQTT_MAX_SUBSCRIPTIONS; i++)
    {
        Sub& s = c.subs[i];
        s.handle = 0;
        s.state = SUB_FREE;
        s.head = 0;
        s.count = 0;
    }
}

/** Connection lost while enabled: the program's subscribes in flight end with CONNECTION_LOST, active subscriptions
 *  wait to be restored and keep their queues. */
void subs_connection_lost(Conn& c)
{
    for (uint8_t i = 0; i < MQTT_MAX_SUBSCRIPTIONS; i++)
    {
        Sub& s = c.subs[i];
        if (s.state == SUB_QUEUED || s.state == SUB_SENT)
            end_sub(c, s, OPENPLC_MQTT_ERR_CONNECTION_LOST);
        else if (s.state == SUB_ACTIVE || s.state == SUB_RESTORE_SENT)
            s.state = SUB_RESTORE;
    }
}

/** Connection closed by the program or a PLC stop: every subscription ends with CONNECTION_LOST, including one
 *  already ended with a handle, which stays ENDED and takes CONNECTION_LOST in place of its earlier error. */
void subs_close(Conn& c)
{
    for (uint8_t i = 0; i < MQTT_MAX_SUBSCRIPTIONS; i++)
    {
        Sub& s = c.subs[i];
        if (s.state == SUB_ENDED && s.handle != 0)
            s.last_error = OPENPLC_MQTT_ERR_CONNECTION_LOST;
        else if (s.state != SUB_FREE && s.state != SUB_ENDED)
            end_sub(c, s, OPENPLC_MQTT_ERR_CONNECTION_LOST);
    }
}

/** Closes the stream and drops buffered bytes, wiping them. */
void drop_stream(Conn& c)
{
    stream_of(c).close();
    c.outbox.clear();
    memset(c.in, 0, sizeof c.in);
    c.in_len = 0;
    c.in_skip = 0;
    c.in_skip_id = false;
    c.in_skip_tail = 0;
    c.ping_pending = false;
}

/** Sends queued bytes; false once the stream is lost. */
bool flush_out(Conn& c, uint32_t now)
{
    const int32_t sent = c.outbox.flush(stream_of(c));
    if (sent < 0)
        return false;
    if (sent > 0)
        c.last_tx_ms = now;
    return true;
}

/** Queues a two-byte control packet (PINGREQ, DISCONNECT) serialized by `serialize`; false when it does not fit. */
bool queue_control(Conn& c, MQTTStatus_t (*serialize)(const MQTTFixedBuffer_t*))
{
    if (c.outbox.room() < 2u)
        return false;
    MQTTFixedBuffer_t buf;
    buf.pBuffer = c.outbox.tail();
    buf.size = 2u;
    if (serialize(&buf) != MQTTSuccess)
        return false;
    c.outbox.commit(2u);
    return true;
}

/** Delay before the next attempt after `failures` failures in a row: 1, 2, 4, 8 and 16 s, then 30 s. */
uint32_t retry_delay_ms(uint8_t failures)
{
    if (failures > RETRY_DOUBLINGS)
        return RETRY_STEADY_MS;
    return RETRY_FIRST_MS << failures;
}

/** Ends an attempt or a connection with `code`: requests in flight end, active subscriptions wait to be restored, and
 *  the next attempt follows on the backoff, counted from now. */
void fail_connection(Conn& c, openplc_mqtt_err code)
{
    const bool was_connected = c.phase == PHASE_CONNECTED;
    drop_stream(c);
    fail_pending_jobs(c, OPENPLC_MQTT_ERR_CONNECTION_LOST);
    subs_connection_lost(c);
    c.error_code = code;
    c.connected = false;
    c.connecting = false;
    c.phase = PHASE_WAIT_RETRY;
    const uint32_t delay = retry_delay_ms(c.retry_count);
    if (c.retry_count <= RETRY_DOUBLINGS)
        c.retry_count++;
    c.retry_at_ms = millis() + delay;
    if (was_connected || code != c.logged_error)
    {
        MQTT_LOG("[mqtt] connection %u: %s (code %d); next attempt in %lu ms", (unsigned)number_of(c),
                 describe(code), (int)code, (unsigned long)delay);
        c.logged_error = code;
    }
}

/** Queues CONNECT for the configuration taken; false when it cannot be serialized. */
bool queue_connect(Conn& c)
{
    const Config& cfg = c.cfg;
    MQTTConnectInfo_t info;
    memset(&info, 0, sizeof info);
    info.cleanSession = true;
    info.keepAliveSeconds = cfg.keep_alive_s;
    if (cfg.client_id_len > 0)
    {
        info.pClientIdentifier = cfg.client_id;
        info.clientIdentifierLength = cfg.client_id_len;
    }
    else
    {
        info.pClientIdentifier = c.generated_id;
        info.clientIdentifierLength = (uint16_t)GENERATED_ID_LEN;
    }
    if (cfg.username_len > 0)
    {
        info.pUserName = cfg.username;
        info.userNameLength = cfg.username_len;
    }
    if (cfg.password_len > 0)
    {
        info.pPassword = cfg.password;
        info.passwordLength = cfg.password_len;
    }
    MQTTPublishInfo_t will;
    memset(&will, 0, sizeof will);
    const MQTTPublishInfo_t* will_info = NULL;
    if (cfg.will_topic_len > 0)
    {
        will.qos = cfg.will_qos == 1u ? MQTTQoS1 : MQTTQoS0;
        will.retain = cfg.will_retain;
        will.pTopicName = cfg.will_topic;
        will.topicNameLength = cfg.will_topic_len;
        will.pPayload = cfg.will_payload;
        will.payloadLength = cfg.will_payload_len;
        will_info = &will;
    }
    size_t remaining = 0;
    size_t size = 0;
    if (MQTT_GetConnectPacketSize(&info, will_info, &remaining, &size) != MQTTSuccess)
        return false;
    if (size > c.outbox.room())
        return false;
    MQTTFixedBuffer_t buf;
    buf.pBuffer = c.outbox.tail();
    buf.size = size;
    if (MQTT_SerializeConnect(&info, will_info, remaining, &buf) != MQTTSuccess)
        return false;
    c.outbox.commit(size);
    return true;
}

/** The stream is open: queue CONNECT and wait for the CONNACK. */
void send_connect(Conn& c, uint32_t now)
{
    if (!queue_connect(c))
    {
        fail_connection(c, OPENPLC_MQTT_ERR_INVALID_INPUT);
        return;
    }
    c.phase = PHASE_MQTT_CONNECTING;
    if (!flush_out(c, now))
        fail_connection(c, OPENPLC_MQTT_ERR_BROKER_UNREACHABLE);
}

/** Follows the stream's connect, TLS handshake included, within the attempt's deadline. */
void step_tcp_connecting(Conn& c, uint32_t now)
{
    bm_stream::Transport& stream = stream_of(c);
    const bm_stream::StreamState state = stream.poll();
    if (state == bm_stream::STREAM_OPEN)
        send_connect(c, now);
    else if (state == bm_stream::STREAM_FAILED)
        fail_connection(c, stream.open_error());
    else if (state != bm_stream::STREAM_CONNECTING || reached(now, c.attempt_deadline_ms))
        fail_connection(c, OPENPLC_MQTT_ERR_BROKER_UNREACHABLE);
}

/** Starts one connection attempt when the pass's connect attempt is granted; otherwise waits for a later pass. */
void begin_attempt(Conn& c, uint32_t now)
{
    if (c.cfg.client_id_len == 0 && c.generated_id[0] == '\0')
        generate_client_id(c);
    bm_stream::Transport& stream = stream_of(c);
    const bm_stream::OpenResult opened = stream.open(c.cfg.broker, c.cfg.port, c.cfg.connect_timeout_ms);
    if (opened == bm_stream::OPEN_DENIED)
        return;
    if (opened == bm_stream::OPEN_FAILED)
    {
        fail_connection(c, stream.open_error());
        return;
    }
    c.connecting = true;
    c.attempt_deadline_ms = now + c.cfg.connect_timeout_ms;
    c.phase = PHASE_TCP_CONNECTING;
    step_tcp_connecting(c, millis());
}

/** The error code of a refusing CONNACK return code: 4 and 5 are authentication, 1 to 3 a refusal. */
openplc_mqtt_err connack_error(uint8_t code)
{
    if (code == 4u || code == 5u)
        return OPENPLC_MQTT_ERR_AUTH_REFUSED;
    if (code >= 1u && code <= 3u)
        return OPENPLC_MQTT_ERR_CONNECT_REFUSED;
    return OPENPLC_MQTT_ERR_PROTOCOL_VIOLATION;
}

/** The broker accepted CONNECT: the backoff starts over. */
void enter_connected(Conn& c, uint32_t now)
{
    c.phase = PHASE_CONNECTED;
    c.ping_pending = false;
    c.last_tx_ms = now;
    c.next_packet_id = 0;
    c.retry_count = 0;
    c.error_code = OPENPLC_MQTT_ERR_OK;
    c.connected = true;
    c.connecting = false;
    c.logged_error = OPENPLC_MQTT_ERR_OK;
    MQTT_LOG("[mqtt] connection %u: connected to %u.%u.%u.%u:%u", (unsigned)number_of(c), (unsigned)c.cfg.broker[0],
             (unsigned)c.cfg.broker[1], (unsigned)c.cfg.broker[2], (unsigned)c.cfg.broker[3], (unsigned)c.cfg.port);
}

/** Whether `j` waits for the acknowledgement of `packet_id`: a QoS 1 publish its PUBACK, an unsubscribe its
 *  UNSUBACK. */
bool job_holds_packet_id(const Job& j, uint16_t packet_id)
{
    return j.state == JOB_SENT && (j.kind == JOB_UNSUBSCRIBE || j.qos == 1u) && j.packet_id == packet_id;
}

/** Whether a publish, subscribe or unsubscribe awaiting its acknowledgement holds `packet_id`. */
bool packet_id_used(const Conn& c, uint16_t packet_id)
{
    for (uint8_t i = 0; i < JOBS_PER_CONNECTION; i++)
    {
        if (job_holds_packet_id(c.jobs[i], packet_id))
            return true;
    }
    for (uint8_t i = 0; i < MQTT_MAX_SUBSCRIPTIONS; i++)
    {
        const Sub& s = c.subs[i];
        if ((s.state == SUB_SENT || s.state == SUB_RESTORE_SENT) && s.packet_id == packet_id)
            return true;
    }
    return false;
}

/** The next packet identifier no request awaiting its acknowledgement holds. */
uint16_t next_packet_id(Conn& c)
{
    for (;;)
    {
        c.next_packet_id = (uint16_t)(c.next_packet_id + 1u);
        if (c.next_packet_id != 0 && !packet_id_used(c, c.next_packet_id))
            return c.next_packet_id;
    }
}

/** The job of `kind` waiting for the acknowledgement of `packet_id`, or NULL. */
Job* job_awaiting(Conn& c, JobKind kind, uint16_t packet_id)
{
    for (uint8_t i = 0; i < JOBS_PER_CONNECTION; i++)
    {
        Job& j = c.jobs[i];
        if (j.kind == kind && job_holds_packet_id(j, packet_id))
            return &j;
    }
    return NULL;
}

/** A PUBACK ends the QoS 1 publish waiting for that packet identifier. */
void handle_puback(Conn& c, uint16_t packet_id)
{
    Job* j = job_awaiting(c, JOB_PUBLISH, packet_id);
    if (j != NULL)
        finish_job(c, *j, JOB_DONE, OPENPLC_MQTT_ERR_OK);
}

/** An UNSUBACK ends the unsubscribe waiting for that packet identifier and every active subscription with its exact
 *  filter. */
void handle_unsuback(Conn& c, uint16_t packet_id)
{
    Job* j = job_awaiting(c, JOB_UNSUBSCRIBE, packet_id);
    if (j == NULL)
        return;
    for (uint8_t i = 0; i < MQTT_MAX_SUBSCRIPTIONS; i++)
    {
        Sub& s = c.subs[i];
        if (s.state == SUB_ACTIVE && s.filter_len == j->topic_len && memcmp(s.filter, j->topic, j->topic_len) == 0)
            end_sub(c, s, OPENPLC_MQTT_ERR_OK);
    }
    finish_job(c, *j, JOB_DONE, OPENPLC_MQTT_ERR_OK);
}

/** Applies a SUBACK return code: 0 or 1 makes the subscribe awaiting `packet_id` active, 0x80 ends it with
 *  SUBSCRIPTION_REFUSED; a SUBACK no subscribe awaits is ignored. False when the code breaks the protocol. */
bool handle_suback(Conn& c, uint16_t packet_id, uint8_t code)
{
    if (code != 0x00u && code != 0x01u && code != 0x80u)
        return false;
    for (uint8_t i = 0; i < MQTT_MAX_SUBSCRIPTIONS; i++)
    {
        Sub& s = c.subs[i];
        if ((s.state != SUB_SENT && s.state != SUB_RESTORE_SENT) || s.packet_id != packet_id)
            continue;
        if (code == 0x80u)
        {
            MQTT_LOG("[mqtt] connection %u: the broker refused a subscription", (unsigned)number_of(c));
            end_sub(c, s, OPENPLC_MQTT_ERR_SUBSCRIPTION_REFUSED);
        }
        else
        {
            s.state = SUB_ACTIVE;
        }
        break;
    }
    return true;
}

/** Queues a received message on every active subscription whose filter matches `topic`; a full queue refuses it with
 *  QUEUE_OVERFLOW and counts it lost, keeping a pending TOO_LONG. The caller checked the lengths against the
 *  profile. */
void deliver(Conn& c, const char* topic, size_t topic_len, const uint8_t* payload, size_t payload_len)
{
    for (uint8_t i = 0; i < MQTT_MAX_SUBSCRIPTIONS; i++)
    {
        Sub& s = c.subs[i];
        if (s.state != SUB_ACTIVE || !topic_matches(s.filter, s.filter_len, topic, topic_len))
            continue;
        if (s.count == MQTT_QUEUE_DEPTH)
        {
            s.lost_count++;
            if (s.last_error != OPENPLC_MQTT_ERR_TOO_LONG)
                s.last_error = OPENPLC_MQTT_ERR_QUEUE_OVERFLOW;
            continue;
        }
        Message& m = s.queue[(s.head + s.count) % MQTT_QUEUE_DEPTH];
        memcpy(m.topic, topic, topic_len);
        m.topic_len = (uint16_t)topic_len;
        if (payload_len > 0)
            memcpy(m.payload, payload, payload_len);
        m.payload_len = (uint16_t)payload_len;
        s.count++;
    }
}

/** Refuses a message whose topic or payload is over the profile: TOO_LONG on every active subscription whose filter
 *  matches its topic. */
void refuse_too_long(Conn& c, const char* topic, size_t topic_len)
{
    for (uint8_t i = 0; i < MQTT_MAX_SUBSCRIPTIONS; i++)
    {
        Sub& s = c.subs[i];
        if (s.state == SUB_ACTIVE && topic_matches(s.filter, s.filter_len, topic, topic_len))
            s.last_error = OPENPLC_MQTT_ERR_TOO_LONG;
    }
}

/** Refuses a message whose topic is too long to buffer and is dropped unread: TOO_LONG on every active subscription
 *  whose filter has a wildcard. */
void refuse_unread_topic(Conn& c)
{
    for (uint8_t i = 0; i < MQTT_MAX_SUBSCRIPTIONS; i++)
    {
        Sub& s = c.subs[i];
        if (s.state == SUB_ACTIVE && has_wildcard(s.filter, s.filter_len))
            s.last_error = OPENPLC_MQTT_ERR_TOO_LONG;
    }
}

/** Whether the outgoing buffer has room for a PUBACK beside the control reserve. */
bool puback_fits(Conn& c)
{
    return c.outbox.room() >= PUBACK_BYTES + CONTROL_RESERVE;
}

/** Queues the PUBACK of a received QoS 1 publish; the caller checked puback_fits(). */
void queue_puback(Conn& c, uint16_t packet_id)
{
    MQTTFixedBuffer_t buf;
    buf.pBuffer = c.outbox.tail();
    buf.size = PUBACK_BYTES;
    if (MQTT_SerializeAck(&buf, MQTT_PACKET_TYPE_PUBACK, packet_id) == MQTTSuccess)
        c.outbox.commit(PUBACK_BYTES);
}

/** Drops the first `n` buffered bytes. */
void consume_in(Conn& c, size_t n)
{
    memmove(c.in, c.in + n, c.in_len - n);
    c.in_len -= n;
    memset(c.in + c.in_len, 0, n);
}

/**
 * Handles a PUBLISH from the broker, whole or, when larger than the incoming buffer, from its first bytes. The flags
 * and the topic length are checked before coreMQTT reads a field and before any copy; the payload of a larger packet
 * is dropped unread, and so is a topic too long to buffer. A topic or payload over the profile is refused with
 * TOO_LONG, never stored.
 *
 * @param buffered Bytes after the fixed header in the buffer, at most the remaining length.
 * @param consumed Receives the bytes to drop from the buffer on DONE and PARTIAL.
 * @return DONE when handled whole; PARTIAL when the rest is to be dropped as it arrives; WAIT for more bytes; STALL
 *         when no PUBACK fits yet; VIOLATION when it breaks the protocol.
 */
PacketResult handle_publish(Conn& c, MQTTPacketInfo_t& pkt, size_t buffered, size_t* consumed)
{
    const uint8_t flags = (uint8_t)(pkt.type & 0x0Fu);
    const uint8_t qos = (uint8_t)((flags >> 1) & 0x03u);
    const size_t id_len = qos == 1u ? 2u : 0u;
    const size_t remaining = pkt.remainingLength;
    const bool whole = buffered == remaining;
    if (qos > 1u || (qos == 0u && (flags & 0x08u) != 0))
        return PACKET_VIOLATION;
    if (remaining < 2u)
        return PACKET_VIOLATION;
    if (buffered < 2u)
        return PACKET_WAIT;
    const size_t topic_len = ((size_t)pkt.pRemainingData[0] << 8) | pkt.pRemainingData[1];
    const size_t head = 2u + topic_len + id_len;
    if (head > remaining)
        return PACKET_VIOLATION;
    if (qos == 1u && !puback_fits(c))
        return PACKET_STALL;
    if (!whole)
    {
        if (pkt.headerLength + head > IN_BYTES)
        {
            *consumed = pkt.headerLength + 2u;
            c.in_skip = topic_len;
            c.in_skip_id = qos == 1u;
            c.in_skip_tail = remaining - head;
            refuse_unread_topic(c);
            return PACKET_PARTIAL;
        }
        if (buffered < head)
            return PACKET_WAIT;
    }

    uint16_t packet_id = 0;
    MQTTPublishInfo_t info;
    memset(&info, 0, sizeof info);
    if (MQTT_DeserializePublish(&pkt, &packet_id, &info) != MQTTSuccess)
        return PACKET_VIOLATION;
    if (!topic_name_valid(info.pTopicName, info.topicNameLength))
        return PACKET_VIOLATION;
    if (info.topicNameLength > MQTT_STRING_LEN || info.payloadLength > MQTT_MAX_PAYLOAD)
        refuse_too_long(c, info.pTopicName, info.topicNameLength);
    else
        deliver(c, info.pTopicName, info.topicNameLength, (const uint8_t*)info.pPayload, info.payloadLength);
    if (qos == 1u)
        queue_puback(c, packet_id);
    *consumed = pkt.headerLength + buffered;
    if (whole)
        return PACKET_DONE;
    c.in_skip = remaining - buffered;
    return PACKET_PARTIAL;
}

/** Handles the packet at the start of the buffer. CONNACK is taken only while connecting; PUBLISH, PUBACK, SUBACK,
 *  UNSUBACK and PINGRESP only once connected. */
PacketResult handle_packet(Conn& c, MQTTPacketInfo_t& pkt, size_t buffered, size_t* consumed, uint32_t now)
{
    uint16_t packet_id = 0;
    bool session_present = false;
    const uint8_t type = pkt.type;
    if ((type & 0xF0u) == MQTT_PACKET_TYPE_PUBLISH && c.phase == PHASE_CONNECTED)
        return handle_publish(c, pkt, buffered, consumed);
    if (buffered < pkt.remainingLength)
        return PACKET_VIOLATION;
    *consumed = pkt.headerLength + pkt.remainingLength;
    if (c.phase == PHASE_MQTT_CONNECTING)
    {
        if (type != MQTT_PACKET_TYPE_CONNACK)
            return PACKET_VIOLATION;
        const MQTTStatus_t st = MQTT_DeserializeAck(&pkt, &packet_id, &session_present);
        if (st == MQTTSuccess)
        {
            enter_connected(c, now);
            return PACKET_DONE;
        }
        if (st == MQTTServerRefused && pkt.remainingLength == 2u)
        {
            fail_connection(c, connack_error(pkt.pRemainingData[1]));
            return PACKET_DONE;
        }
        return PACKET_VIOLATION;
    }
    if (c.phase != PHASE_CONNECTED)
        return PACKET_VIOLATION;
    const MQTTStatus_t st = MQTT_DeserializeAck(&pkt, &packet_id, &session_present);
    switch (type)
    {
        case MQTT_PACKET_TYPE_PUBACK:
            if (st != MQTTSuccess)
                return PACKET_VIOLATION;
            handle_puback(c, packet_id);
            return PACKET_DONE;
        case MQTT_PACKET_TYPE_SUBACK:
            if ((st != MQTTSuccess && st != MQTTServerRefused) || pkt.remainingLength != 3u ||
                !handle_suback(c, packet_id, pkt.pRemainingData[2]))
                return PACKET_VIOLATION;
            return PACKET_DONE;
        case MQTT_PACKET_TYPE_UNSUBACK:
            if (st != MQTTSuccess)
                return PACKET_VIOLATION;
            handle_unsuback(c, packet_id);
            return PACKET_DONE;
        case MQTT_PACKET_TYPE_PINGRESP:
            if (st != MQTTSuccess)
                return PACKET_VIOLATION;
            c.ping_pending = false;
            return PACKET_DONE;
        default:
            return PACKET_VIOLATION;
    }
}

/** Drops the bytes left of a PUBLISH larger than the incoming buffer, acknowledging it on the way when its topic was
 *  too long to buffer. DONE once dropped whole, WAIT for more bytes, STALL when no PUBACK fits yet, VIOLATION for a
 *  packet identifier 0. */
PacketResult skip_incoming(Conn& c)
{
    for (;;)
    {
        if (c.in_skip > 0)
        {
            const size_t n = c.in_skip < c.in_len ? c.in_skip : c.in_len;
            consume_in(c, n);
            c.in_skip -= n;
            if (c.in_skip > 0)
                return PACKET_WAIT;
        }
        if (!c.in_skip_id)
            return PACKET_DONE;
        if (c.in_len < 2u)
            return PACKET_WAIT;
        if (!puback_fits(c))
            return PACKET_STALL;
        const uint16_t packet_id = (uint16_t)(((unsigned)c.in[0] << 8) | c.in[1]);
        if (packet_id == 0)
            return PACKET_VIOLATION;
        consume_in(c, 2u);
        queue_puback(c, packet_id);
        c.in_skip_id = false;
        c.in_skip = c.in_skip_tail;
        c.in_skip_tail = 0;
    }
}

/** Handles buffered packets until `handled` reaches MQTT_RX_PACKETS_PER_PASS; `stop` is set when it does or a PUBACK
 *  does not fit, so the pass reads no more. */
ReadResult parse_incoming(Conn& c, uint32_t now, uint8_t& handled, bool& stop)
{
    while (handled < MQTT_RX_PACKETS_PER_PASS)
    {
        PacketResult r;
        size_t consumed = 0;
        if (c.in_skip > 0 || c.in_skip_id)
        {
            r = skip_incoming(c);
        }
        else
        {
            if (c.in_len == 0)
                return READ_OK;
            MQTTPacketInfo_t pkt;
            memset(&pkt, 0, sizeof pkt);
            size_t available = c.in_len;
            const MQTTStatus_t st = MQTT_ProcessIncomingPacketTypeAndLength(c.in, &available, &pkt);
            if (st == MQTTNeedMoreBytes || st == MQTTNoDataAvailable)
                return READ_OK;
            if (st != MQTTSuccess)
                return READ_VIOLATION;
            const size_t total = pkt.headerLength + pkt.remainingLength;
            if (total > c.in_len && total <= IN_BYTES)
                return READ_OK;
            if (total > c.in_len && (pkt.type & 0xF0u) != MQTT_PACKET_TYPE_PUBLISH)
                return READ_VIOLATION;
            const size_t buffered = (total > c.in_len ? c.in_len : total) - pkt.headerLength;
            pkt.pRemainingData = c.in + pkt.headerLength;
            r = handle_packet(c, pkt, buffered, &consumed, now);
            if (c.phase == PHASE_WAIT_RETRY)
                return READ_OK;
            if (r == PACKET_DONE || r == PACKET_PARTIAL)
                consume_in(c, consumed);
        }
        switch (r)
        {
            case PACKET_DONE:
                handled++;
                break;
            case PACKET_PARTIAL:
                break;
            case PACKET_WAIT:
                return READ_OK;
            case PACKET_STALL:
                stop = true;
                return READ_OK;
            case PACKET_VIOLATION:
                return READ_VIOLATION;
        }
    }
    stop = true;
    return READ_OK;
}

/** Handles what is buffered, reads the stream once and handles what came, at most MQTT_RX_PACKETS_PER_PASS packets in
 *  all. Any end of the stream is a loss. */
ReadResult read_incoming(Conn& c, uint32_t now)
{
    uint8_t handled = 0;
    bool stop = false;
    ReadResult r = parse_incoming(c, now, handled, stop);
    if (r != READ_OK || stop || c.phase == PHASE_WAIT_RETRY)
        return r;
    if (c.in_len == IN_BYTES)
        return READ_VIOLATION;
    const int32_t n = stream_of(c).read(c.in + c.in_len, IN_BYTES - c.in_len);
    if (n < 0)
        return READ_LOST;
    if (n == 0)
        return READ_OK;
    c.in_len += (size_t)n;
    return parse_incoming(c, now, handled, stop);
}

/** Waits for the CONNACK within the attempt's deadline; a close or no CONNACK in time is BROKER_UNREACHABLE. */
void step_mqtt_connecting(Conn& c, uint32_t now)
{
    if (!flush_out(c, now))
    {
        fail_connection(c, OPENPLC_MQTT_ERR_BROKER_UNREACHABLE);
        return;
    }
    const ReadResult r = read_incoming(c, now);
    if (r == READ_LOST)
        fail_connection(c, OPENPLC_MQTT_ERR_BROKER_UNREACHABLE);
    else if (r == READ_VIOLATION)
        fail_connection(c, OPENPLC_MQTT_ERR_PROTOCOL_VIOLATION);
    else if (c.phase == PHASE_MQTT_CONNECTING && reached(now, c.attempt_deadline_ms))
        fail_connection(c, OPENPLC_MQTT_ERR_BROKER_UNREACHABLE);
}

/** The queued job started first, or NULL. */
Job* oldest_queued_job(Conn& c)
{
    Job* oldest = NULL;
    for (uint8_t i = 0; i < JOBS_PER_CONNECTION; i++)
    {
        Job& j = c.jobs[i];
        if (j.state == JOB_QUEUED && (oldest == NULL || (int32_t)(j.order - oldest->order) < 0))
            oldest = &j;
    }
    return oldest;
}

/** The subscription to subscribe next: one to restore, else the program's queued subscribe started first, or NULL. */
Sub* next_sub_to_send(Conn& c)
{
    Sub* oldest = NULL;
    for (uint8_t i = 0; i < MQTT_MAX_SUBSCRIPTIONS; i++)
    {
        Sub& s = c.subs[i];
        if (s.state == SUB_RESTORE)
            return &s;
        if (s.state == SUB_QUEUED && (oldest == NULL || (int32_t)(s.order - oldest->order) < 0))
            oldest = &s;
    }
    return oldest;
}

/** Result of serializing one request into the outgoing buffer. */
enum SendResult : uint8_t
{
    SEND_QUEUED,
    SEND_NO_ROOM,
    SEND_FAILED
};

/** Serializes a publish job, taking a packet identifier at QoS 1 (0 at QoS 0); `size` receives its length. */
SendResult serialize_publish(Conn& c, const Job& j, uint16_t* packet_id, size_t* size)
{
    MQTTPublishInfo_t info;
    memset(&info, 0, sizeof info);
    info.qos = j.qos == 1u ? MQTTQoS1 : MQTTQoS0;
    info.retain = j.retain;
    info.pTopicName = j.topic;
    info.topicNameLength = j.topic_len;
    info.pPayload = j.payload;
    info.payloadLength = j.payload_len;
    size_t remaining = 0;
    if (MQTT_GetPublishPacketSize(&info, &remaining, size) != MQTTSuccess)
        return SEND_FAILED;
    if (*size + CONTROL_RESERVE > c.outbox.room())
        return SEND_NO_ROOM;
    *packet_id = j.qos == 1u ? next_packet_id(c) : 0u;
    MQTTFixedBuffer_t buf;
    buf.pBuffer = c.outbox.tail();
    buf.size = *size;
    return MQTT_SerializePublish(&info, *packet_id, remaining, &buf) == MQTTSuccess ? SEND_QUEUED : SEND_FAILED;
}

/** Serializes SUBSCRIBE, or UNSUBSCRIBE when `unsubscribe`, for one filter with a new packet identifier; `size`
 *  receives its length. */
SendResult serialize_filter(Conn& c, bool unsubscribe, const char* filter, uint16_t filter_len, uint8_t qos,
                            uint16_t* packet_id, size_t* size)
{
    MQTTSubscribeInfo_t info;
    memset(&info, 0, sizeof info);
    info.qos = qos == 1u ? MQTTQoS1 : MQTTQoS0;
    info.pTopicFilter = filter;
    info.topicFilterLength = filter_len;
    size_t remaining = 0;
    MQTTStatus_t st = unsubscribe ? MQTT_GetUnsubscribePacketSize(&info, 1, &remaining, size)
                                  : MQTT_GetSubscribePacketSize(&info, 1, &remaining, size);
    if (st != MQTTSuccess)
        return SEND_FAILED;
    if (*size + CONTROL_RESERVE > c.outbox.room())
        return SEND_NO_ROOM;
    *packet_id = next_packet_id(c);
    MQTTFixedBuffer_t buf;
    buf.pBuffer = c.outbox.tail();
    buf.size = *size;
    st = unsubscribe ? MQTT_SerializeUnsubscribe(&info, 1, *packet_id, remaining, &buf)
                     : MQTT_SerializeSubscribe(&info, 1, *packet_id, remaining, &buf);
    return st == MQTTSuccess ? SEND_QUEUED : SEND_FAILED;
}

/** Serializes one queued publish or unsubscribe job into the outgoing buffer; false when it waits for room. */
bool send_job(Conn& c, Job& j)
{
    uint16_t packet_id = 0;
    size_t size = 0;
    const SendResult r = j.kind == JOB_UNSUBSCRIBE
                             ? serialize_filter(c, true, j.topic, j.topic_len, 0, &packet_id, &size)
                             : serialize_publish(c, j, &packet_id, &size);
    if (r == SEND_NO_ROOM)
        return false;
    if (r == SEND_FAILED)
    {
        finish_job(c, j, JOB_FAILED, OPENPLC_MQTT_ERR_INVALID_INPUT);
        return true;
    }
    c.outbox.commit(size);
    j.packet_id = packet_id;
    j.flush_mark = c.outbox.queued();
    j.state = JOB_SENT;
    return true;
}

/** Serializes SUBSCRIBE for a queued or restored subscription; false when it waits for room. A restore is timed from
 *  now, the program's subscribe from its start. */
bool send_subscribe(Conn& c, Sub& s, uint32_t now)
{
    uint16_t packet_id = 0;
    size_t size = 0;
    const SendResult r = serialize_filter(c, false, s.filter, s.filter_len, s.qos, &packet_id, &size);
    if (r == SEND_NO_ROOM)
        return false;
    if (r == SEND_FAILED)
    {
        end_sub(c, s, OPENPLC_MQTT_ERR_INVALID_INPUT);
        return true;
    }
    c.outbox.commit(size);
    s.packet_id = packet_id;
    if (s.state == SUB_RESTORE)
    {
        s.start_ms = now;
        s.state = SUB_RESTORE_SENT;
    }
    else
    {
        s.state = SUB_SENT;
    }
    return true;
}

/** Serializes what waits while the outgoing buffer has room: subscriptions to restore first, then the program's
 *  publishes, subscribes and unsubscribes in the order they were started. */
void start_queued_requests(Conn& c, uint32_t now)
{
    for (;;)
    {
        Sub* s = next_sub_to_send(c);
        Job* j = oldest_queued_job(c);
        const bool sub_first =
            s != NULL && (j == NULL || s->state == SUB_RESTORE || (int32_t)(s->order - j->order) < 0);
        const bool sent = sub_first ? send_subscribe(c, *s, now) : j != NULL && send_job(c, *j);
        if (!sent)
            return;
    }
}

/** Ends QoS 0 publishes once sent, and publishes, subscribes and unsubscribes past the acknowledgement timeout. */
void settle_requests(Conn& c, uint32_t now)
{
    for (uint8_t i = 0; i < JOBS_PER_CONNECTION; i++)
    {
        Job& j = c.jobs[i];
        if (j.state == JOB_SENT && j.kind == JOB_PUBLISH && j.qos == 0u &&
            (int32_t)(c.outbox.sent() - j.flush_mark) >= 0)
            finish_job(c, j, JOB_DONE, OPENPLC_MQTT_ERR_OK);
        else if ((j.state == JOB_QUEUED || j.state == JOB_SENT) && now - j.start_ms >= ACK_TIMEOUT_MS)
            finish_job(c, j, JOB_FAILED, OPENPLC_MQTT_ERR_ACK_TIMEOUT);
    }
    for (uint8_t i = 0; i < MQTT_MAX_SUBSCRIPTIONS; i++)
    {
        Sub& s = c.subs[i];
        if ((s.state == SUB_QUEUED || s.state == SUB_SENT || s.state == SUB_RESTORE_SENT) &&
            now - s.start_ms >= ACK_TIMEOUT_MS)
            end_sub(c, s, OPENPLC_MQTT_ERR_ACK_TIMEOUT);
    }
}

/** Sends PINGREQ after a keep-alive period without sending; false when the PINGRESP is overdue. */
bool keep_alive(Conn& c, uint32_t now)
{
    if (c.cfg.keep_alive_s == 0)
        return true;
    if (c.ping_pending)
        return now - c.ping_sent_ms < ACK_TIMEOUT_MS;
    if (now - c.last_tx_ms >= (uint32_t)c.cfg.keep_alive_s * 1000u && queue_control(c, MQTT_SerializePingreq))
    {
        c.ping_pending = true;
        c.ping_sent_ms = now;
    }
    return true;
}

/** Services an established connection: reads, sends, acknowledgements, timeouts and keep-alive. */
void step_connected(Conn& c, uint32_t now)
{
    const ReadResult r = read_incoming(c, now);
    if (r == READ_LOST)
    {
        fail_connection(c, OPENPLC_MQTT_ERR_CONNECTION_LOST);
        return;
    }
    if (r == READ_VIOLATION)
    {
        fail_connection(c, OPENPLC_MQTT_ERR_PROTOCOL_VIOLATION);
        return;
    }
    start_queued_requests(c, now);
    if (!keep_alive(c, now) || !flush_out(c, now))
    {
        fail_connection(c, OPENPLC_MQTT_ERR_CONNECTION_LOST);
        return;
    }
    settle_requests(c, now);
}

/** Advances an active connection by one step. */
void step(Conn& c, uint32_t now)
{
    switch (c.phase)
    {
        case PHASE_WAIT_RETRY:
            if (reached(now, c.retry_at_ms))
                begin_attempt(c, now);
            break;
        case PHASE_TCP_CONNECTING:
            step_tcp_connecting(c, now);
            break;
        case PHASE_MQTT_CONNECTING:
            step_mqtt_connecting(c, now);
            break;
        case PHASE_CONNECTED:
            step_connected(c, now);
            break;
        case PHASE_CONFIG_ERROR:
            break;
    }
}

/** Sends DISCONNECT when connected and the stream takes it now, closes without waiting, ends jobs and subscriptions
 *  with CONNECTION_LOST and wipes the credentials. */
void close_session(Conn& c)
{
    if (c.phase == PHASE_CONNECTED && queue_control(c, MQTT_SerializeDisconnect))
    {
        flush_out(c, millis());
        for (uint8_t round = 0; round < CLOSE_DRAIN_READS && stream_of(c).read(c.in, sizeof c.in) > 0; round++)
        {
        }
    }
    drop_stream(c);
    fail_pending_jobs(c, OPENPLC_MQTT_ERR_CONNECTION_LOST);
    subs_close(c);
    wipe_credentials(c.cfg);
    c.generated_id[0] = '\0';
    c.phase = PHASE_WAIT_RETRY;
    c.error_code = OPENPLC_MQTT_ERR_OK;
    c.connected = false;
    c.connecting = false;
}

/** Fills a client status from the slot. */
void read_status(const Conn& c, openplc_mqtt_client_status* st)
{
    st->connected = c.connected;
    st->busy = c.connecting;
    st->error_code = c.error_code;
    st->error = c.error_code != OPENPLC_MQTT_ERR_OK;
}

/** Reports `code` as the client's error. */
openplc_mqtt_err report_error(openplc_mqtt_client_status* st, openplc_mqtt_err code)
{
    st->error = true;
    st->error_code = code;
    return code;
}

#if BM_TLS_ENABLED
/** Slots that hold a TLS connection: taken (closing included) with a configuration that uses TLS and was accepted. */
uint8_t tls_connections_held()
{
    uint8_t held = 0;
    for (uint8_t i = 0; i < MQTT_MAX_CONNECTIONS; i++)
    {
        const Conn& c = g_conns[i];
        if (c.state != SLOT_FREE && c.cfg.tls && c.phase != PHASE_CONFIG_ERROR)
            held++;
    }
    return held;
}
#endif

/** Rising edge of enable: takes a free slot and the configuration. A TLS connection beyond MQTT_MAX_TLS_CONNECTIONS
 *  takes no slot and gets LIMIT_REACHED, as a connection beyond MQTT_MAX_CONNECTIONS does. */
openplc_mqtt_err claim_slot(uint8_t* slot, const openplc_mqtt_client_config* cfg, openplc_mqtt_client_status* st)
{
    Conn* c = NULL;
    for (uint8_t i = 0; i < MQTT_MAX_CONNECTIONS && c == NULL; i++)
    {
        if (g_conns[i].state == SLOT_FREE)
            c = &g_conns[i];
    }
    if (c == NULL)
        return report_error(st, OPENPLC_MQTT_ERR_LIMIT_REACHED);
    reset_jobs(*c);
    reset_subs(*c);
    openplc_mqtt_err config_error = snapshot_config(c->cfg, cfg);
#if BM_TLS_ENABLED
    if (config_error == OPENPLC_MQTT_ERR_OK && c->cfg.tls)
    {
        if (tls_connections_held() >= MQTT_MAX_TLS_CONNECTIONS)
        {
            wipe_credentials(c->cfg);
            c->cfg.tls = false;
            return report_error(st, OPENPLC_MQTT_ERR_LIMIT_REACHED);
        }
        config_error = bm_tls::select_ca((uint8_t)(c - g_conns), cfg->ca_cert_name, cfg->ca_cert_name_len);
    }
#endif
    c->phase = config_error == OPENPLC_MQTT_ERR_OK ? PHASE_WAIT_RETRY : PHASE_CONFIG_ERROR;
    c->retry_at_ms = millis();
    c->retry_count = 0;
    c->outbox.clear();
    memset(c->in, 0, sizeof c->in);
    c->in_len = 0;
    c->in_skip = 0;
    c->in_skip_id = false;
    c->in_skip_tail = 0;
    c->ping_pending = false;
    c->logged_error = config_error;
    c->generated_id[0] = '\0';
    c->error_code = config_error;
    c->connected = false;
    c->connecting = config_error == OPENPLC_MQTT_ERR_OK;
    c->state = SLOT_ACTIVE;
    *slot = number_of(*c);
    if (config_error != OPENPLC_MQTT_ERR_OK)
        MQTT_LOG("[mqtt] connection %u: not connecting, %s (code %d)", (unsigned)*slot, describe(config_error),
                 (int)config_error);
    read_status(*c, st);
    return st->error ? st->error_code : OPENPLC_MQTT_ERR_OK;
}

/** The slot behind `slot` when it is active and connected, or NULL. */
Conn* connected_conn(uint8_t slot)
{
    Conn* c = slot_conn(slot);
    if (c == NULL || c->state != SLOT_ACTIVE || !c->connected)
        return NULL;
    return c;
}

/** Whether `j` ended before `other`, by their finish order. */
bool ended_before(const Job& j, const Job& other)
{
    return (int32_t)(j.finished_seq - other.finished_seq) < 0;
}

/** Takes a free job, else the job that ended longest ago among those whose end was read, else the job that ended
 *  longest ago; NULL when every job is in flight. */
Job* claim_job(Conn& c, uint8_t* index_out)
{
    uint8_t oldest_read = JOBS_PER_CONNECTION;
    uint8_t oldest = JOBS_PER_CONNECTION;
    for (uint8_t i = 0; i < JOBS_PER_CONNECTION; i++)
    {
        const Job& j = c.jobs[i];
        if (j.state == JOB_FREE)
        {
            *index_out = i;
            return &c.jobs[i];
        }
        if (j.state != JOB_DONE && j.state != JOB_FAILED)
            continue;
        if (oldest == JOBS_PER_CONNECTION || ended_before(j, c.jobs[oldest]))
            oldest = i;
        if (j.end_read && (oldest_read == JOBS_PER_CONNECTION || ended_before(j, c.jobs[oldest_read])))
            oldest_read = i;
    }
    const uint8_t best = oldest_read != JOBS_PER_CONNECTION ? oldest_read : oldest;
    if (best == JOBS_PER_CONNECTION)
        return NULL;
    *index_out = best;
    return &c.jobs[best];
}

/** Claims a job of `slot`'s connection, copies `topic` and `payload` into it and queues it; the caller checked the
 *  inputs. OK with the handle in `job_out`, NOT_CONNECTED or LIMIT_REACHED. */
openplc_mqtt_err start_job(uint8_t slot, JobKind kind, const char* topic, size_t topic_len, const uint8_t* payload,
                           size_t payload_len, uint8_t qos, bool retain, uint16_t* job_out)
{
    Conn* c = connected_conn(slot);
    if (c == NULL)
        return OPENPLC_MQTT_ERR_NOT_CONNECTED;
    uint8_t index = 0;
    Job* j = claim_job(*c, &index);
    if (j == NULL)
        return OPENPLC_MQTT_ERR_LIMIT_REACHED;
    j->generation = (uint16_t)((j->generation + 1u) & ((1u << (16 - JOB_INDEX_BITS)) - 1u));
    if (j->generation == 0)
        j->generation = 1;
    j->kind = kind;
    memcpy(j->topic, topic, topic_len);
    j->topic_len = (uint16_t)topic_len;
    if (payload_len > 0)
        memcpy(j->payload, payload, payload_len);
    j->payload_len = payload_len;
    j->qos = qos;
    j->retain = retain;
    j->start_ms = millis();
    j->order = c->next_order++;
    j->error_code = OPENPLC_MQTT_ERR_OK;
    j->end_read = false;
    j->handle = (uint16_t)((j->generation << JOB_INDEX_BITS) | index);
    j->state = JOB_QUEUED;
    *job_out = j->handle;
    return OPENPLC_MQTT_ERR_OK;
}

/** Checks a topic filter: TOO_LONG over MQTT_STRING_LEN bytes, then INVALID_INPUT when empty or malformed, else OK. */
openplc_mqtt_err check_filter(const char* filter, size_t filter_len)
{
    if (filter_len > MQTT_STRING_LEN)
        return OPENPLC_MQTT_ERR_TOO_LONG;
    if (!topic_filter_valid(filter, filter_len))
        return OPENPLC_MQTT_ERR_INVALID_INPUT;
    return OPENPLC_MQTT_ERR_OK;
}

/** Takes a free subscription, or the one that ended longest ago; NULL when every one is in use. */
Sub* claim_sub(Conn& c, uint8_t* index_out)
{
    uint8_t best = MQTT_MAX_SUBSCRIPTIONS;
    for (uint8_t i = 0; i < MQTT_MAX_SUBSCRIPTIONS; i++)
    {
        const Sub& s = c.subs[i];
        if (s.state == SUB_FREE)
        {
            best = i;
            break;
        }
        if (s.state == SUB_ENDED &&
            (best == MQTT_MAX_SUBSCRIPTIONS || (int32_t)(s.finished_seq - c.subs[best].finished_seq) < 0))
            best = i;
    }
    if (best == MQTT_MAX_SUBSCRIPTIONS)
        return NULL;
    *index_out = best;
    return &c.subs[best];
}

/** The subscription `sub` names on the connection of `slot` while its handle is current, or NULL. */
Sub* sub_of(uint8_t slot, uint8_t sub)
{
    Conn* c = slot_conn(slot);
    const uint8_t index = (uint8_t)(sub & ((1u << SUB_INDEX_BITS) - 1u));
    if (c == NULL || index >= MQTT_MAX_SUBSCRIPTIONS || c->subs[index].handle != sub)
        return NULL;
    return &c->subs[index];
}

}

#if MQTT_DEBUG_LOG
void mqtt_logf(const char* fmt, ...)
{
    char line[128];
    va_list args;
    va_start(args, fmt);
    vsnprintf(line, sizeof line, fmt, args);
    va_end(args);
    MQTT_DEBUG_PORT.print(line);
    MQTT_DEBUG_PORT.print("\r\n");
}
#endif

void mqtt_task(uint32_t)
{
#if BM_TLS_ENABLED
    bm_tls::service();
#endif
    const bool running = runtime_get_plc_state() == PLC_STATE_RUNNING;
    for (uint8_t i = 0; i < MQTT_MAX_CONNECTIONS; i++)
    {
        Conn& c = g_conns[i];
        if (c.state == SLOT_CLOSING || (c.state == SLOT_ACTIVE && !running))
        {
            MQTT_LOG("[mqtt] connection %u: closed (%s)", (unsigned)number_of(c),
                     c.state == SLOT_CLOSING ? "disabled by the program" : "PLC stopped");
            close_session(c);
            c.state = SLOT_FREE;
        }
        else if (c.state == SLOT_ACTIVE)
        {
            step(c, millis());
        }
    }
}

extern "C" {

openplc_mqtt_err openplc_mqtt_client_poll(uint8_t* slot, const openplc_mqtt_client_config* cfg, bool enable,
                                          openplc_mqtt_client_status* status_out)
{
    if (status_out == NULL)
        return OPENPLC_MQTT_ERR_INVALID_INPUT;
    status_out->connected = false;
    status_out->busy = false;
    status_out->error = false;
    status_out->error_code = OPENPLC_MQTT_ERR_OK;
    if (slot == NULL)
        return report_error(status_out, OPENPLC_MQTT_ERR_INVALID_INPUT);
    if (*slot > MQTT_MAX_CONNECTIONS)
    {
        *slot = 0;
        return report_error(status_out, OPENPLC_MQTT_ERR_INVALID_INPUT);
    }
    Conn* c = slot_conn(*slot);
    if (c != NULL && c->state != SLOT_ACTIVE)
    {
        *slot = 0;
        c = NULL;
    }
    if (c == NULL)
        return enable ? claim_slot(slot, cfg, status_out) : OPENPLC_MQTT_ERR_OK;
    if (!enable)
    {
        c->state = SLOT_CLOSING;
        *slot = 0;
        return OPENPLC_MQTT_ERR_OK;
    }
    read_status(*c, status_out);
    return status_out->error ? status_out->error_code : OPENPLC_MQTT_ERR_OK;
}

openplc_mqtt_err openplc_mqtt_publish_start(uint8_t slot, const char* topic, size_t topic_len, const uint8_t* payload,
                                            size_t payload_len, uint8_t qos, bool retain, uint16_t* job_out)
{
    if (job_out == NULL || slot > MQTT_MAX_CONNECTIONS)
        return OPENPLC_MQTT_ERR_INVALID_INPUT;
    if (!given(topic, topic_len) || qos > 1u || (payload == NULL && payload_len > 0))
        return OPENPLC_MQTT_ERR_INVALID_INPUT;
    if (topic_len > MQTT_STRING_LEN || payload_len > MQTT_MAX_PAYLOAD)
        return OPENPLC_MQTT_ERR_TOO_LONG;
    if (!topic_name_valid(topic, topic_len))
        return OPENPLC_MQTT_ERR_INVALID_INPUT;
    return start_job(slot, JOB_PUBLISH, topic, topic_len, payload, payload_len, qos, retain, job_out);
}

openplc_mqtt_err openplc_mqtt_job_poll(uint8_t slot, uint16_t job, openplc_mqtt_job_status* status_out)
{
    if (status_out == NULL)
        return OPENPLC_MQTT_ERR_INVALID_INPUT;
    status_out->busy = false;
    status_out->done = false;
    status_out->error = true;
    status_out->error_code = OPENPLC_MQTT_ERR_CONNECTION_LOST;
    if (slot > MQTT_MAX_CONNECTIONS || job == 0)
    {
        status_out->error_code = OPENPLC_MQTT_ERR_INVALID_INPUT;
        return status_out->error_code;
    }
    Conn* c = slot_conn(slot);
    if (c == NULL)
        return status_out->error_code;
    Job& j = c->jobs[job & ((1u << JOB_INDEX_BITS) - 1u)];
    if (j.handle != job)
        return status_out->error_code;
    switch (j.state)
    {
        case JOB_QUEUED:
        case JOB_SENT:
            status_out->busy = true;
            status_out->error = false;
            break;
        case JOB_DONE:
            status_out->done = true;
            status_out->error = false;
            j.end_read = true;
            break;
        case JOB_FAILED:
            status_out->error_code = j.error_code;
            j.end_read = true;
            break;
        case JOB_FREE:
            break;
    }
    if (!status_out->error)
        status_out->error_code = OPENPLC_MQTT_ERR_OK;
    return status_out->error ? status_out->error_code : OPENPLC_MQTT_ERR_OK;
}

openplc_mqtt_err openplc_mqtt_subscribe_start(uint8_t slot, const char* filter, size_t filter_len, uint8_t qos,
                                              uint8_t* sub_out)
{
    if (sub_out == NULL || slot > MQTT_MAX_CONNECTIONS || qos > 1u)
        return OPENPLC_MQTT_ERR_INVALID_INPUT;
    const openplc_mqtt_err filter_err = check_filter(filter, filter_len);
    if (filter_err != OPENPLC_MQTT_ERR_OK)
        return filter_err;
    Conn* c = connected_conn(slot);
    if (c == NULL)
        return OPENPLC_MQTT_ERR_NOT_CONNECTED;
    uint8_t index = 0;
    Sub* s = claim_sub(*c, &index);
    if (s == NULL)
        return OPENPLC_MQTT_ERR_LIMIT_REACHED;
    s->generation = (uint8_t)((s->generation + 1u) & ((1u << (8 - SUB_INDEX_BITS)) - 1u));
    if (s->generation == 0)
        s->generation = 1;
    memcpy(s->filter, filter, filter_len);
    s->filter_len = (uint16_t)filter_len;
    s->qos = qos;
    s->start_ms = millis();
    s->order = c->next_order++;
    s->last_error = OPENPLC_MQTT_ERR_OK;
    s->lost_count = 0;
    s->head = 0;
    s->count = 0;
    s->handle = (uint8_t)((s->generation << SUB_INDEX_BITS) | index);
    s->state = SUB_QUEUED;
    *sub_out = s->handle;
    return OPENPLC_MQTT_ERR_OK;
}

openplc_mqtt_err openplc_mqtt_unsubscribe_start(uint8_t slot, const char* filter, size_t filter_len, uint16_t* job_out)
{
    if (job_out == NULL || slot > MQTT_MAX_CONNECTIONS)
        return OPENPLC_MQTT_ERR_INVALID_INPUT;
    const openplc_mqtt_err filter_err = check_filter(filter, filter_len);
    if (filter_err != OPENPLC_MQTT_ERR_OK)
        return filter_err;
    return start_job(slot, JOB_UNSUBSCRIBE, filter, filter_len, NULL, 0, 0, false, job_out);
}

openplc_mqtt_err openplc_mqtt_subscription_poll(uint8_t slot, uint8_t sub, openplc_mqtt_subscription_status* status_out)
{
    if (status_out == NULL)
        return OPENPLC_MQTT_ERR_INVALID_INPUT;
    status_out->subscribed = false;
    status_out->lost_count = 0;
    status_out->last_error_code = OPENPLC_MQTT_ERR_CONNECTION_LOST;
    if (slot > MQTT_MAX_CONNECTIONS || sub == 0)
    {
        status_out->last_error_code = OPENPLC_MQTT_ERR_INVALID_INPUT;
        return status_out->last_error_code;
    }
    Sub* s = sub_of(slot, sub);
    if (s == NULL)
        return status_out->last_error_code;
    status_out->subscribed = s->state == SUB_ACTIVE;
    status_out->lost_count = s->lost_count;
    status_out->last_error_code = s->last_error;
    if (s->last_error == OPENPLC_MQTT_ERR_TOO_LONG)
        s->last_error = OPENPLC_MQTT_ERR_OK;
    return status_out->last_error_code;
}

int openplc_mqtt_receive_pop(uint8_t slot, uint8_t sub, char* topic, size_t topic_cap, size_t* topic_len_out,
                             uint8_t* payload, size_t payload_cap, size_t* payload_len_out)
{
    if (topic_len_out == NULL || payload_len_out == NULL)
        return -(int)OPENPLC_MQTT_ERR_INVALID_INPUT;
    *topic_len_out = 0;
    *payload_len_out = 0;
    if (slot > MQTT_MAX_CONNECTIONS || sub == 0 || (topic == NULL && topic_cap > 0) ||
        (payload == NULL && payload_cap > 0))
        return -(int)OPENPLC_MQTT_ERR_INVALID_INPUT;
    Sub* s = sub_of(slot, sub);
    if (s == NULL || s->count == 0 ||
        (s->state != SUB_ACTIVE && s->state != SUB_RESTORE && s->state != SUB_RESTORE_SENT))
        return 0;
    Message& m = s->queue[s->head];
    s->head = (uint8_t)((s->head + 1u) % MQTT_QUEUE_DEPTH);
    s->count--;
    int result = -(int)OPENPLC_MQTT_ERR_TOO_LONG;
    if (m.topic_len <= topic_cap && m.payload_len <= payload_cap)
    {
        if (m.topic_len > 0)
            memcpy(topic, m.topic, m.topic_len);
        if (m.payload_len > 0)
            memcpy(payload, m.payload, m.payload_len);
        *topic_len_out = m.topic_len;
        *payload_len_out = m.payload_len;
        result = 1;
    }
    memset(&m, 0, sizeof m);
    return result;
}

}

#endif
