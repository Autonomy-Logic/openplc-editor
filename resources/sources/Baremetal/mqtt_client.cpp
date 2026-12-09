// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®

#include "mqtt_client.h"

#if MQTT_ENABLED

#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#include <Arduino.h>

#include "bm_stream.h"
#include "core_mqtt_serializer.h"
#include "modbus_master_util.h"
#include "mqtt_log.h"
#include "openplc.h"
#include "openplc_mqtt.h"

#if MQTT_TLS_ENABLED
#error "mqtt_client: MQTT_TLS_ENABLED needs a TLS transport, and this firmware has only the plain one"
#endif

namespace {

/** Publish jobs one connection holds, in flight or finished and still readable. */
const uint8_t JOBS_PER_CONNECTION = 4;

/** Bits of a job handle that hold the job's index in its connection. */
const uint8_t JOB_INDEX_BITS = 2;

/** A QoS 1 publish not acknowledged within this, and a PINGREQ not answered within it, end with a timeout. */
const uint32_t ACK_TIMEOUT_MS = 10000u;

/** Delay before the next attempt after a failed or lost connection while enabled. */
const uint32_t RETRY_MS = 1000u;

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

/** Bytes of incoming packets buffered per connection: CONNACK, PUBACK and PINGRESP are the packets expected. */
const size_t IN_BYTES = 16;

/** Reads of the stream per connection and call of mqtt_task(); those after the first only while slack remains. */
const uint8_t READ_ROUNDS = 4;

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

/** State of a publish job. */
enum JobState : uint8_t
{
    JOB_FREE,
    JOB_QUEUED,
    JOB_SENT,
    JOB_DONE,
    JOB_FAILED
};

/** Result of reading and handling incoming packets. */
enum ReadResult : uint8_t
{
    READ_OK,
    READ_LOST,
    READ_VIOLATION
};

/** One publish job. The handle changes on every start, so a stale handle never reads it. */
struct Job
{
    JobState state;
    uint16_t handle;
    uint16_t generation;
    openplc_mqtt_err error_code;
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
    Config cfg;
    uint32_t attempt_deadline_ms;
    uint32_t retry_at_ms;
    uint32_t last_tx_ms;
    uint32_t ping_sent_ms;
    bool ping_pending;
    uint16_t next_packet_id;
    char generated_id[GENERATED_ID_LEN + 1];
    uint8_t out[OUT_BYTES];
    bm_stream::Outbox outbox;
    uint8_t in[IN_BYTES];
    size_t in_len;
};

/** Every connection slot; slot number n is g_conns[n - 1]. */
Conn g_conns[MQTT_MAX_CONNECTIONS];

/** The program's slot number of `c`. */
uint8_t number_of(const Conn& c)
{
    return (uint8_t)(&c - g_conns + 1);
}

/** The stream of `c`. */
bm_stream::Transport& stream_of(const Conn& c)
{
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

/** Whether `topic` is a topic name: at least one byte, no NUL and no wildcard. */
bool topic_name_valid(const char* topic, size_t len)
{
    if (!given(topic, len))
        return false;
    return memchr(topic, '\0', len) == NULL && memchr(topic, '+', len) == NULL && memchr(topic, '#', len) == NULL;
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
 *  TLS and host names are refused first, in that order. */
openplc_mqtt_err snapshot_config(Config& out, const openplc_mqtt_client_config* cfg)
{
    wipe_credentials(out);
    out.client_id_len = 0;
    out.will_topic_len = 0;
    out.will_payload_len = 0;
    if (cfg == NULL)
        return OPENPLC_MQTT_ERR_INVALID_INPUT;
    if (given(cfg->client_cert_name, cfg->client_cert_name_len) || given(cfg->client_key, cfg->client_key_len))
        return OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET;
    if (cfg->tls)
        return OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET;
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

/** Ends a job: DONE, or FAILED with `code`, readable by job_poll until the slot is taken again. */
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

/** Closes the stream and drops buffered bytes, wiping them. */
void drop_stream(Conn& c)
{
    stream_of(c).close();
    c.outbox.clear();
    memset(c.in, 0, sizeof c.in);
    c.in_len = 0;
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

/** Ends an attempt or a connection with `code`; the next attempt follows RETRY_MS later. */
void fail_connection(Conn& c, openplc_mqtt_err code)
{
    const bool was_connected = c.phase == PHASE_CONNECTED;
    drop_stream(c);
    fail_pending_jobs(c, OPENPLC_MQTT_ERR_CONNECTION_LOST);
    c.error_code = code;
    c.connected = false;
    c.connecting = false;
    c.phase = PHASE_WAIT_RETRY;
    c.retry_at_ms = millis() + RETRY_MS;
    if (was_connected || code != c.logged_error)
    {
        MQTT_LOG("[mqtt] connection %u: %s (code %d); next attempt in %lu ms", (unsigned)number_of(c),
                 describe(code), (int)code, (unsigned long)RETRY_MS);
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

/** Follows the stream's connect within the attempt's deadline. */
void step_tcp_connecting(Conn& c, uint32_t now)
{
    const bm_stream::StreamState state = stream_of(c).poll();
    if (state == bm_stream::STREAM_OPEN)
        send_connect(c, now);
    else if (state != bm_stream::STREAM_CONNECTING || reached(now, c.attempt_deadline_ms))
        fail_connection(c, OPENPLC_MQTT_ERR_BROKER_UNREACHABLE);
}

/** Starts one connection attempt when the pass's connect attempt is granted; otherwise waits for a later pass. */
void begin_attempt(Conn& c, uint32_t now)
{
    if (c.cfg.client_id_len == 0 && c.generated_id[0] == '\0')
        generate_client_id(c);
    const bm_stream::OpenResult opened =
        stream_of(c).open(c.cfg.broker, c.cfg.port, c.cfg.connect_timeout_ms);
    if (opened == bm_stream::OPEN_DENIED)
        return;
    if (opened == bm_stream::OPEN_FAILED)
    {
        fail_connection(c, OPENPLC_MQTT_ERR_BROKER_UNREACHABLE);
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

/** The broker accepted CONNECT. */
void enter_connected(Conn& c, uint32_t now)
{
    c.phase = PHASE_CONNECTED;
    c.ping_pending = false;
    c.last_tx_ms = now;
    c.next_packet_id = 0;
    c.error_code = OPENPLC_MQTT_ERR_OK;
    c.connected = true;
    c.connecting = false;
    c.logged_error = OPENPLC_MQTT_ERR_OK;
    MQTT_LOG("[mqtt] connection %u: connected to %u.%u.%u.%u:%u", (unsigned)number_of(c), (unsigned)c.cfg.broker[0],
             (unsigned)c.cfg.broker[1], (unsigned)c.cfg.broker[2], (unsigned)c.cfg.broker[3], (unsigned)c.cfg.port);
}

/** A PUBACK ends the QoS 1 publish waiting for that packet identifier. */
void handle_puback(Conn& c, uint16_t packet_id)
{
    for (uint8_t i = 0; i < JOBS_PER_CONNECTION; i++)
    {
        Job& j = c.jobs[i];
        if (j.state == JOB_SENT && j.qos == 1u && j.packet_id == packet_id)
        {
            finish_job(c, j, JOB_DONE, OPENPLC_MQTT_ERR_OK);
            return;
        }
    }
}

/** Handles one whole packet; false when its type is not expected now or it is malformed. CONNACK is taken only
 *  while connecting, PUBACK and PINGRESP only once connected. */
bool handle_packet(Conn& c, const MQTTPacketInfo_t& pkt, uint32_t now)
{
    uint16_t packet_id = 0;
    bool session_present = false;
    if (c.phase == PHASE_MQTT_CONNECTING)
    {
        if (pkt.type != MQTT_PACKET_TYPE_CONNACK)
            return false;
        const MQTTStatus_t st = MQTT_DeserializeAck(&pkt, &packet_id, &session_present);
        if (st == MQTTSuccess)
        {
            enter_connected(c, now);
            return true;
        }
        if (st == MQTTServerRefused && pkt.remainingLength == 2u)
        {
            fail_connection(c, connack_error(pkt.pRemainingData[1]));
            return true;
        }
        return false;
    }
    if (pkt.type != MQTT_PACKET_TYPE_PUBACK && pkt.type != MQTT_PACKET_TYPE_PINGRESP)
        return false;
    if (MQTT_DeserializeAck(&pkt, &packet_id, &session_present) != MQTTSuccess)
        return false;
    if (pkt.type == MQTT_PACKET_TYPE_PUBACK)
        handle_puback(c, packet_id);
    else
        c.ping_pending = false;
    return true;
}

/** Handles the whole packets buffered; READ_VIOLATION for one not expected or larger than the buffer. */
ReadResult parse_incoming(Conn& c, uint32_t now)
{
    while (c.in_len > 0)
    {
        MQTTPacketInfo_t pkt;
        memset(&pkt, 0, sizeof pkt);
        size_t available = c.in_len;
        const MQTTStatus_t st = MQTT_ProcessIncomingPacketTypeAndLength(c.in, &available, &pkt);
        if (st == MQTTNeedMoreBytes || st == MQTTNoDataAvailable)
            return READ_OK;
        if (st != MQTTSuccess)
            return READ_VIOLATION;
        const size_t total = pkt.headerLength + pkt.remainingLength;
        if (total > IN_BYTES)
            return READ_VIOLATION;
        if (total > c.in_len)
            return READ_OK;
        pkt.pRemainingData = c.in + pkt.headerLength;
        const bool handled = handle_packet(c, pkt, now);
        if (c.phase == PHASE_WAIT_RETRY)
            return READ_OK;
        if (!handled)
            return READ_VIOLATION;
        memmove(c.in, c.in + total, c.in_len - total);
        c.in_len -= total;
    }
    return READ_OK;
}

/** Reads what the stream has and handles the packets; rounds after the first run only while slack remains. Any
 *  end of the stream is a loss. */
ReadResult read_incoming(Conn& c, uint32_t now, uint32_t started_us, uint32_t slack_us)
{
    for (uint8_t round = 0; round < READ_ROUNDS; round++)
    {
        if (round > 0 && (uint32_t)(micros() - started_us) >= slack_us)
            break;
        const int32_t n = stream_of(c).read(c.in + c.in_len, IN_BYTES - c.in_len);
        if (n < 0)
            return READ_LOST;
        if (n == 0)
            break;
        c.in_len += (size_t)n;
        const ReadResult r = parse_incoming(c, now);
        if (r != READ_OK || c.phase == PHASE_WAIT_RETRY)
            return r;
    }
    return READ_OK;
}

/** Waits for the CONNACK within the attempt's deadline; a close or no CONNACK in time is BROKER_UNREACHABLE. */
void step_mqtt_connecting(Conn& c, uint32_t now, uint32_t started_us, uint32_t slack_us)
{
    if (!flush_out(c, now))
    {
        fail_connection(c, OPENPLC_MQTT_ERR_BROKER_UNREACHABLE);
        return;
    }
    const ReadResult r = read_incoming(c, now, started_us, slack_us);
    if (r == READ_LOST)
        fail_connection(c, OPENPLC_MQTT_ERR_BROKER_UNREACHABLE);
    else if (r == READ_VIOLATION)
        fail_connection(c, OPENPLC_MQTT_ERR_PROTOCOL_VIOLATION);
    else if (c.phase == PHASE_MQTT_CONNECTING && reached(now, c.attempt_deadline_ms))
        fail_connection(c, OPENPLC_MQTT_ERR_BROKER_UNREACHABLE);
}

/** The queued job started first, or NULL. */
Job* oldest_queued(Conn& c)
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

/** Whether a QoS 1 publish awaiting its PUBACK holds `packet_id`. */
bool packet_id_used(const Conn& c, uint16_t packet_id)
{
    for (uint8_t i = 0; i < JOBS_PER_CONNECTION; i++)
    {
        const Job& j = c.jobs[i];
        if (j.state == JOB_SENT && j.qos == 1u && j.packet_id == packet_id)
            return true;
    }
    return false;
}

/** The next packet identifier no publish awaiting its PUBACK holds. */
uint16_t next_packet_id(Conn& c)
{
    for (;;)
    {
        c.next_packet_id = (uint16_t)(c.next_packet_id + 1u);
        if (c.next_packet_id != 0 && !packet_id_used(c, c.next_packet_id))
            return c.next_packet_id;
    }
}

/** Serializes one queued publish into the outgoing buffer; false when it waits for room. */
bool send_job(Conn& c, Job& j)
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
    size_t size = 0;
    if (MQTT_GetPublishPacketSize(&info, &remaining, &size) != MQTTSuccess)
    {
        finish_job(c, j, JOB_FAILED, OPENPLC_MQTT_ERR_INVALID_INPUT);
        return true;
    }
    if (size + CONTROL_RESERVE > c.outbox.room())
        return false;
    const uint16_t packet_id = j.qos == 1u ? next_packet_id(c) : 0u;
    MQTTFixedBuffer_t buf;
    buf.pBuffer = c.outbox.tail();
    buf.size = size;
    if (MQTT_SerializePublish(&info, packet_id, remaining, &buf) != MQTTSuccess)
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

/** Serializes the queued publishes in the order they were started, while the outgoing buffer has room. */
void start_queued_jobs(Conn& c)
{
    for (Job* j = oldest_queued(c); j != NULL && send_job(c, *j); j = oldest_queued(c))
    {
    }
}

/** Ends QoS 0 publishes once sent, and publishes past the acknowledgement timeout. */
void settle_jobs(Conn& c, uint32_t now)
{
    for (uint8_t i = 0; i < JOBS_PER_CONNECTION; i++)
    {
        Job& j = c.jobs[i];
        if (j.state == JOB_SENT && j.qos == 0u && (int32_t)(c.outbox.sent() - j.flush_mark) >= 0)
            finish_job(c, j, JOB_DONE, OPENPLC_MQTT_ERR_OK);
        else if ((j.state == JOB_QUEUED || j.state == JOB_SENT) && now - j.start_ms >= ACK_TIMEOUT_MS)
            finish_job(c, j, JOB_FAILED, OPENPLC_MQTT_ERR_ACK_TIMEOUT);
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
void step_connected(Conn& c, uint32_t now, uint32_t started_us, uint32_t slack_us)
{
    const ReadResult r = read_incoming(c, now, started_us, slack_us);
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
    start_queued_jobs(c);
    if (!keep_alive(c, now) || !flush_out(c, now))
    {
        fail_connection(c, OPENPLC_MQTT_ERR_CONNECTION_LOST);
        return;
    }
    settle_jobs(c, now);
}

/** Advances an active connection by one step. */
void step(Conn& c, uint32_t now, uint32_t started_us, uint32_t slack_us)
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
            step_mqtt_connecting(c, now, started_us, slack_us);
            break;
        case PHASE_CONNECTED:
            step_connected(c, now, started_us, slack_us);
            break;
        case PHASE_CONFIG_ERROR:
            break;
    }
}

/** Sends DISCONNECT when connected and the stream takes it now, closes without waiting, ends jobs in flight with
 *  CONNECTION_LOST and wipes the credentials. */
void close_session(Conn& c)
{
    if (c.phase == PHASE_CONNECTED && queue_control(c, MQTT_SerializeDisconnect))
    {
        flush_out(c, millis());
        for (uint8_t round = 0; round < READ_ROUNDS && stream_of(c).read(c.in, sizeof c.in) > 0; round++)
        {
        }
    }
    drop_stream(c);
    fail_pending_jobs(c, OPENPLC_MQTT_ERR_CONNECTION_LOST);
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

/** Rising edge of enable: takes a free slot and the configuration. */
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
    const openplc_mqtt_err config_error = snapshot_config(c->cfg, cfg);
    c->phase = config_error == OPENPLC_MQTT_ERR_OK ? PHASE_WAIT_RETRY : PHASE_CONFIG_ERROR;
    c->retry_at_ms = millis();
    c->outbox.clear();
    c->in_len = 0;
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

/** Takes a free job, or the job that ended longest ago; NULL when every job is in flight. */
Job* claim_job(Conn& c, uint8_t* index_out)
{
    uint8_t best = JOBS_PER_CONNECTION;
    for (uint8_t i = 0; i < JOBS_PER_CONNECTION; i++)
    {
        const Job& j = c.jobs[i];
        if (j.state == JOB_FREE)
        {
            best = i;
            break;
        }
        if ((j.state == JOB_DONE || j.state == JOB_FAILED) &&
            (best == JOBS_PER_CONNECTION || (int32_t)(j.finished_seq - c.jobs[best].finished_seq) < 0))
            best = i;
    }
    if (best == JOBS_PER_CONNECTION)
        return NULL;
    *index_out = best;
    return &c.jobs[best];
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

void mqtt_task(uint32_t slack_us)
{
    const uint32_t started_us = micros();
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
            step(c, millis(), started_us, slack_us);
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
    j->handle = (uint16_t)((j->generation << JOB_INDEX_BITS) | index);
    j->state = JOB_QUEUED;
    *job_out = j->handle;
    return OPENPLC_MQTT_ERR_OK;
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
    const Job& j = c->jobs[job & ((1u << JOB_INDEX_BITS) - 1u)];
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
            break;
        case JOB_FAILED:
            status_out->error_code = j.error_code;
            break;
        case JOB_FREE:
            break;
    }
    if (!status_out->error)
        status_out->error_code = OPENPLC_MQTT_ERR_OK;
    return status_out->error ? status_out->error_code : OPENPLC_MQTT_ERR_OK;
}

openplc_mqtt_err openplc_mqtt_subscribe_start(uint8_t, const char*, size_t, uint8_t, uint8_t*)
{
    return OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET;
}

openplc_mqtt_err openplc_mqtt_unsubscribe_start(uint8_t, const char*, size_t, uint16_t*)
{
    return OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET;
}

openplc_mqtt_err openplc_mqtt_subscription_poll(uint8_t, uint8_t, openplc_mqtt_subscription_status* status_out)
{
    if (status_out != NULL)
    {
        status_out->subscribed = false;
        status_out->lost_count = 0;
        status_out->last_error_code = OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET;
    }
    return OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET;
}

int openplc_mqtt_receive_pop(uint8_t, uint8_t, char*, size_t, size_t* topic_len_out, uint8_t*, size_t,
                             size_t* payload_len_out)
{
    if (topic_len_out != NULL)
        *topic_len_out = 0;
    if (payload_len_out != NULL)
        *payload_len_out = 0;
    return -(int)OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET;
}

}

#endif
