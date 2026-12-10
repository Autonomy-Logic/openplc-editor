// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®

#include "harness.h"

#include <stdio.h>
#include <string.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <thread>
#include <utility>

#include "Arduino.h"
#include "SPI.h"
#include "arduino_runtime_glue.h"
#include "baremetal_net.h"
#include "modbus_master.h"
#include "modbus_pdu.h"
#include "mqtt_client.h"
#include "mqtt_config.h"
#include "openplc.h"

namespace harness {

namespace {

std::atomic<uint64_t> g_now_us(1000000);
std::recursive_mutex g_lock;
std::thread::id g_loop_thread;
std::mutex g_passes_lock;
std::condition_variable g_passes_changed;
uint64_t g_passes = 0;
uint32_t g_pass_attempts = 0;
bool g_pass_closed = false;
bool g_attempt_after_close = false;
bool g_failed = false;
std::deque<Peer> g_peers;

/** The registered tests, in registration order. */
std::vector<std::pair<const char *, void (*)()>> &tests()
{
    static std::vector<std::pair<const char *, void (*)()>> all;
    return all;
}

/** The connection a peer is on, or nullptr before its first one. */
PeerConnection *current(Peer *p)
{
    return p->connections.empty() ? nullptr : &p->connections.back();
}

/** The scripted broker's answer to one complete packet from the client. */
void broker_react(Peer *p, const Packet &packet)
{
    const BrokerScript &s = p->script;
    const size_t number = p->connections.size();
    if (packet.type == 1 && s.connack_rc >= 0)
    {
        const uint8_t connack[4] = {0x20, 0x02, 0x00, (uint8_t)s.connack_rc};
        peer_send(p, connack, sizeof connack, s.connack_delay_ms);
        if (s.close_after_connack_ms >= 0 && number == s.close_connection)
            p->close_at_us = now_us() + (uint64_t)(s.connack_delay_ms + (uint32_t)s.close_after_connack_ms) * 1000u;
    }
    else if (packet.type == 3)
    {
        if (s.drop_on_publish && number == s.drop_connection)
        {
            p->close_at_us = now_us();
            return;
        }
        const PublishInfo info = parse_publish(packet);
        if (info.qos == 1 && s.puback)
        {
            const uint8_t puback[4] = {0x40, 0x02, (uint8_t)(info.packet_id >> 8), (uint8_t)info.packet_id};
            peer_send(p, puback, sizeof puback, s.puback_delay_ms);
        }
    }
    else if (packet.type == 8 && s.suback)
    {
        const SubscribeInfo info = parse_subscribe(packet);
        std::vector<uint8_t> suback = {0x90, (uint8_t)(2 + info.filters.size()), (uint8_t)(info.packet_id >> 8),
                                       (uint8_t)info.packet_id};
        for (uint8_t qos : info.qos)
            suback.push_back(s.suback_rc >= 0 ? (uint8_t)s.suback_rc : qos);
        peer_send(p, suback.data(), suback.size());
    }
    else if (packet.type == 10 && s.unsuback)
    {
        const SubscribeInfo info = parse_subscribe(packet);
        const uint8_t unsuback[4] = {0xB0, 0x02, (uint8_t)(info.packet_id >> 8), (uint8_t)info.packet_id};
        peer_send(p, unsuback, sizeof unsuback);
    }
    else if (packet.type == 12 && s.pingresp)
    {
        const uint8_t pingresp[2] = {0xD0, 0x00};
        peer_send(p, pingresp, sizeof pingresp);
    }
}

/** The remaining-length field of MQTT 3.1.1 for `length`. */
std::vector<uint8_t> remaining_length(size_t length)
{
    std::vector<uint8_t> out;
    do
    {
        uint8_t digit = (uint8_t)(length % 128);
        length /= 128;
        if (length > 0)
            digit |= 0x80;
        out.push_back(digit);
    } while (length > 0);
    return out;
}

/** Splits the bytes a connection received into packets, reacting to each complete one. */
void parse_packets(Peer *p)
{
    PeerConnection *c = current(p);
    while (c->parsed < c->received.size())
    {
        const std::vector<uint8_t> &r = c->received;
        size_t at = c->parsed + 1;
        uint32_t remaining = 0;
        uint32_t shift = 0;
        bool complete_length = false;
        while (at < r.size() && shift <= 21)
        {
            remaining |= (uint32_t)(r[at] & 0x7F) << shift;
            shift += 7;
            if ((r[at++] & 0x80) == 0)
            {
                complete_length = true;
                break;
            }
        }
        if (!complete_length || r.size() - at < remaining)
            return;
        Packet packet;
        packet.type = (uint8_t)(r[c->parsed] >> 4);
        packet.flags = (uint8_t)(r[c->parsed] & 0x0F);
        packet.body.assign(r.begin() + (long)at, r.begin() + (long)(at + remaining));
        packet.at_ms = now_us() / 1000u;
        c->parsed = at + remaining;
        c->packets.push_back(packet);
        if (p->is_broker)
            broker_react(p, packet);
    }
}

/** Reads a 16-bit big-endian length and that many bytes at `at`; empty and `ok` false when they run past the end. */
std::string read_string(const std::vector<uint8_t> &b, size_t &at, bool &ok)
{
    if (at + 2 > b.size())
    {
        ok = false;
        return std::string();
    }
    const size_t len = (size_t)((b[at] << 8) | b[at + 1]);
    at += 2;
    if (at + len > b.size())
    {
        ok = false;
        return std::string();
    }
    std::string out(b.begin() + (long)at, b.begin() + (long)(at + len));
    at += len;
    return out;
}

}

uint8_t plc_state = PLC_STATE_RUNNING;
std::string serial_output;
uint32_t name_lookups = 0;

uint64_t now_us()
{
    return g_now_us.load();
}

uint64_t now_ms()
{
    return g_now_us / 1000u;
}

void advance_ms(uint32_t ms)
{
    g_now_us.fetch_add((uint64_t)ms * 1000u);
}

Lock::Lock()
{
    g_lock.lock();
}

Lock::~Lock()
{
    g_lock.unlock();
}

void set_loop_thread()
{
    g_loop_thread = std::this_thread::get_id();
}

bool on_loop_thread()
{
    return std::this_thread::get_id() == g_loop_thread;
}

uint64_t passes_run()
{
    std::lock_guard<std::mutex> guard(g_passes_lock);
    return g_passes;
}

bool wait_for_passes(uint64_t target, uint32_t real_timeout_ms)
{
    std::unique_lock<std::mutex> guard(g_passes_lock);
    return g_passes_changed.wait_for(guard, std::chrono::milliseconds(real_timeout_ms),
                                     [&] { return g_passes >= target; });
}

Peer &peer(uint8_t a, uint8_t b, uint8_t c, uint8_t d, uint16_t port)
{
    Lock lock;
    const uint8_t ip[4] = {a, b, c, d};
    Peer *found = peer_at(ip, port);
    if (found != nullptr)
        return *found;
    g_peers.push_back(Peer());
    Peer &p = g_peers.back();
    memcpy(p.ip, ip, 4);
    p.port = port;
    return p;
}

Peer &broker(uint8_t a, uint8_t b, uint8_t c, uint8_t d, uint16_t port, const BrokerScript &script)
{
    Lock lock;
    Peer &p = peer(a, b, c, d, port);
    p.is_broker = true;
    p.script = script;
    return p;
}

Peer *peer_at(const uint8_t ip[4], uint16_t port)
{
    Lock lock;
    for (Peer &p : g_peers)
    {
        if (p.port == port && memcmp(p.ip, ip, 4) == 0)
            return &p;
    }
    return nullptr;
}

ConnectOutcome peer_attempt(Peer *p)
{
    Lock lock;
    note_attempt();
    if (p == nullptr)
        return ConnectOutcome{true, 0};
    const uint64_t now = now_us();
    p->attempts++;
    p->attempt_ms.push_back(now / 1000u);
    const bool refused = p->mode == REFUSE || p->attempts <= p->refuse_first ||
                         (p->refuse_from_us != 0 && now >= p->refuse_from_us) ||
                         (p->accept_from_us != 0 && now < p->accept_from_us);
    if (refused)
        return ConnectOutcome{true, 0};
    p->open = true;
    p->established = false;
    return ConnectOutcome{false, p->mode == PENDING ? p->connect_ms : 0};
}

void peer_established(Peer *p)
{
    Lock lock;
    p->open = true;
    p->established = true;
    p->established_at_us = now_us();
    p->close_at_us = 0;
    p->to_client.clear();
    p->connections.push_back(PeerConnection());
    if (p->layer != nullptr)
        p->layer->established(*p);
}

void peer_receive(Peer *p, const uint8_t *buf, size_t len)
{
    Lock lock;
    PeerConnection *c = current(p);
    if (c == nullptr || len == 0)
        return;
    c->raw.insert(c->raw.end(), buf, buf + len);
    if (p->layer != nullptr)
        p->layer->wire_in(*p, buf, len);
    else
        peer_app_in(p, buf, len);
}

void peer_app_in(Peer *p, const uint8_t *buf, size_t len)
{
    Lock lock;
    PeerConnection *c = current(p);
    if (c == nullptr || len == 0)
        return;
    c->received.insert(c->received.end(), buf, buf + len);
    parse_packets(p);
}

void peer_reset(Peer *p)
{
    Lock lock;
    p->close_at_us = now_us();
    PeerConnection *c = current(p);
    if (c != nullptr && c->peer_closed_ms == 0)
        c->peer_closed_ms = now_us() / 1000u;
}

size_t peer_due(const Peer *p)
{
    Lock lock;
    const uint64_t now = now_us();
    size_t due = 0;
    for (const Chunk &chunk : p->to_client)
    {
        if (chunk.due_us > now)
            break;
        due += chunk.bytes.size();
    }
    return due;
}

size_t peer_take(Peer *p, uint8_t *buf, size_t cap)
{
    Lock lock;
    const uint64_t now = now_us();
    size_t taken = 0;
    while (taken < cap && !p->to_client.empty() && p->to_client.front().due_us <= now)
    {
        Chunk &chunk = p->to_client.front();
        const size_t n = std::min(cap - taken, chunk.bytes.size());
        memcpy(buf + taken, chunk.bytes.data(), n);
        chunk.bytes.erase(chunk.bytes.begin(), chunk.bytes.begin() + (long)n);
        taken += n;
        if (chunk.bytes.empty())
            p->to_client.pop_front();
    }
    if (taken > 0 && p->layer != nullptr)
        p->layer->taken(*p);
    return taken;
}

bool peer_closed(const Peer *p)
{
    Lock lock;
    return p->close_at_us != 0 && now_us() >= p->close_at_us;
}

bool peer_eof(const Peer *p)
{
    Lock lock;
    return peer_closed(p) && peer_due(p) == 0;
}

void peer_client_closed(Peer *p)
{
    Lock lock;
    if (p->open)
        note_close();
    PeerConnection *c = current(p);
    if (c != nullptr && p->open)
    {
        c->closed_by_client = true;
        c->client_closed_ms = now_us() / 1000u;
    }
    p->open = false;
    p->established = false;
    p->to_client.clear();
}

void peer_send(Peer *p, const uint8_t *buf, size_t len, uint32_t delay_ms)
{
    Lock lock;
    if (p->layer != nullptr)
        p->layer->app_out(*p, buf, len, delay_ms);
    else
        peer_send_raw(p, buf, len, delay_ms);
}

void peer_send_raw(Peer *p, const uint8_t *buf, size_t len, uint32_t delay_ms)
{
    Lock lock;
    Chunk chunk;
    chunk.due_us = now_us() + (uint64_t)delay_ms * 1000u;
    chunk.bytes.assign(buf, buf + len);
    p->to_client.push_back(chunk);
}

void note_attempt()
{
    Lock lock;
    g_pass_attempts++;
    if (g_pass_closed)
        g_attempt_after_close = true;
}

void note_close()
{
    Lock lock;
    g_pass_closed = true;
}

void Stats::add(const PassLog &log)
{
    passes++;
    max_hold_ms = std::max(max_hold_ms, log.hold_ms);
    max_attempts = std::max(max_attempts, log.attempts);
    if (log.attempt_after_close)
        attempts_after_close++;
}

PassLog pass(const std::function<void()> &scan)
{
    {
        Lock lock;
        for (Peer &p : g_peers)
        {
            if (p.tx_room_per_pass != SIZE_MAX)
                p.tx_room = p.tx_room_per_pass;
        }
        g_pass_attempts = 0;
        g_pass_closed = false;
        g_attempt_after_close = false;
    }
    const uint64_t start = now_us();
    bm_net::pass_begin();
    mb_master_commit_inputs();
    if (plc_state == PLC_STATE_RUNNING)
        scan();
    mb_master_sample_outputs();
    mb_master_task();
    mqtt_task(SCAN_MS * 1000u);
    PassLog log;
    {
        Lock lock;
        log = {(uint32_t)((now_us() - start) / 1000u), g_pass_attempts, g_attempt_after_close};
    }
    advance_ms(SCAN_MS);
    {
        std::lock_guard<std::mutex> guard(g_passes_lock);
        g_passes++;
    }
    g_passes_changed.notify_all();
    return log;
}

void passes(uint32_t count, const std::function<void()> &scan, Stats &stats)
{
    for (uint32_t i = 0; i < count; i++)
        stats.add(pass(scan));
}

bool run_until(const std::function<void()> &scan, const std::function<bool()> &done, uint32_t max_ms, Stats &stats)
{
    const uint64_t until = now_ms() + max_ms;
    while (now_ms() < until)
    {
        stats.add(pass(scan));
        if (done())
            return true;
    }
    return false;
}

void run_for(const std::function<void()> &scan, uint32_t ms, Stats &stats)
{
    const uint64_t until = now_ms() + ms;
    while (now_ms() < until)
        stats.add(pass(scan));
}

MqttClient::MqttClient()
{
    memset(&cfg, 0, sizeof cfg);
    memset(&status, 0, sizeof status);
    set_broker("10.0.0.5");
    cfg.port = 1883;
    cfg.client_id = "line1-plc";
    cfg.client_id_len = strlen(cfg.client_id);
    cfg.tls = false;
    cfg.keep_alive_ms = 30000;
    cfg.connect_timeout_ms = 10000;
}

void MqttClient::set_broker(const char *name)
{
    cfg.broker = name;
    cfg.broker_len = strlen(name);
}

void MqttClient::set_credentials(const char *user, const char *password)
{
    cfg.username = user;
    cfg.username_len = strlen(user);
    cfg.password = password;
    cfg.password_len = strlen(password);
}

void MqttClient::set_client_cert(const char *name)
{
    cfg.client_cert_name = name;
    cfg.client_cert_name_len = strlen(name);
}

void MqttClient::set_client_key(const char *name)
{
    cfg.client_key = name;
    cfg.client_key_len = strlen(name);
}

void MqttClient::set_tls(bool tls)
{
    cfg.tls = tls;
}

void MqttClient::set_ca_cert(const char *name)
{
    cfg.ca_cert_name = name;
    cfg.ca_cert_name_len = strlen(name);
}

void MqttClient::set_port(uint16_t port)
{
    cfg.port = port;
}

void MqttClient::scan()
{
    returned = openplc_mqtt_client_poll(&slot, &cfg, enable, &status);
    if (!enable)
        return;
    if (status.connected)
        ever_connected = true;
    if (status.error && (codes.empty() || codes.back() != status.error_code))
        codes.push_back(status.error_code);
}

MqttJob::MqttJob()
{
    memset(&status, 0, sizeof status);
}

void MqttJob::scan()
{
    if (started != OPENPLC_MQTT_ERR_OK)
        return;
    openplc_mqtt_job_poll(slot, job, &status);
    const char state = status.error ? 'E' : status.done ? 'D' : status.busy ? 'B' : '-';
    if (states.empty() || states.back() != state)
        states.push_back(state);
    if (status.error && (codes.empty() || codes.back() != status.error_code))
        codes.push_back(status.error_code);
}

void MqttPublish::start(const MqttClient &client, const char *topic, const std::string &payload, uint8_t qos, bool retain)
{
    slot = client.slot;
    started = openplc_mqtt_publish_start(slot, topic, strlen(topic), (const uint8_t *)payload.data(), payload.size(),
                                         qos, retain, &job);
}

void MqttUnsubscribe::start(const MqttClient &client, const std::string &filter)
{
    slot = client.slot;
    started = openplc_mqtt_unsubscribe_start(slot, filter.data(), filter.size(), &job);
}

MqttSubscribe::MqttSubscribe()
{
    memset(&status, 0, sizeof status);
}

void MqttSubscribe::start(const MqttClient &client, const std::string &filter, uint8_t qos)
{
    slot = client.slot;
    started = openplc_mqtt_subscribe_start(slot, filter.data(), filter.size(), qos, &sub);
    if (started != OPENPLC_MQTT_ERR_OK && (codes.empty() || codes.back() != started))
        codes.push_back(started);
}

void MqttSubscribe::scan(bool read)
{
    received = false;
    if (started != OPENPLC_MQTT_ERR_OK)
        return;
    returned = openplc_mqtt_subscription_poll(slot, sub, &status);
    if (returned != OPENPLC_MQTT_ERR_OK && (codes.empty() || codes.back() != returned))
        codes.push_back(returned);
    if (!status.subscribed || !read)
        return;
    Message message;
    const int popped = pop(message);
    if (popped == 1)
    {
        received = true;
        messages.push_back(message);
    }
}

int MqttSubscribe::pop(Message &out)
{
    char topic[MQTT_STRING_LEN];
    char payload[MQTT_MAX_PAYLOAD + 1];
    size_t topic_len = 0;
    size_t payload_len = 0;
    const int popped = openplc_mqtt_receive_pop(slot, sub, topic, sizeof topic, &topic_len, (uint8_t *)payload,
                                                sizeof payload, &payload_len);
    if (popped == 1)
    {
        out.topic.assign(topic, std::min(topic_len, sizeof topic));
        out.payload.assign(payload, std::min(payload_len, sizeof payload));
    }
    else if (popped < 0)
    {
        const openplc_mqtt_err code = (openplc_mqtt_err)(-popped);
        if (codes.empty() || codes.back() != code)
            codes.push_back(code);
    }
    return popped;
}

bool connect(MqttClient &client, uint32_t max_ms)
{
    client.enable = true;
    const uint64_t until = now_ms() + max_ms;
    while (now_ms() < until)
    {
        pass([&] { client.scan(); });
        if (client.status.connected)
            return true;
    }
    return false;
}

bool subscribe(MqttClient &client, MqttSubscribe &sub, const std::string &filter, uint8_t qos, uint32_t max_ms)
{
    pass([&] {
        client.scan();
        sub.start(client, filter, qos);
        sub.scan(false);
    });
    Stats stats;
    return run_until([&] {
        client.scan();
        sub.scan(false);
    },
                     [&] { return sub.status.subscribed; }, max_ms, stats);
}

std::vector<Packet> packets_on(const Peer &p, size_t connection, uint8_t type)
{
    std::vector<Packet> out;
    if (connection == 0 || connection > p.connections.size())
        return out;
    for (const Packet &packet : p.connections[connection - 1].packets)
    {
        if (packet.type == type)
            out.push_back(packet);
    }
    return out;
}

uint64_t filter_sent_ms(const Peer &p, size_t connection, uint8_t type, const std::string &filter)
{
    for (const Packet &packet : packets_on(p, connection, type))
    {
        const SubscribeInfo info = parse_subscribe(packet);
        if (std::find(info.filters.begin(), info.filters.end(), filter) != info.filters.end())
            return packet.at_ms;
    }
    return 0;
}

bool subscribed_on(const Peer &p, size_t connection, const std::string &filter)
{
    return filter_sent_ms(p, connection, 8, filter) != 0;
}

bool unsubscribed_on(const Peer &p, size_t connection, const std::string &filter)
{
    return filter_sent_ms(p, connection, 10, filter) != 0;
}

SubscribeInfo parse_subscribe(const Packet &packet)
{
    SubscribeInfo info;
    const std::vector<uint8_t> &b = packet.body;
    if ((packet.type != 8 && packet.type != 10) || b.size() < 2)
        return info;
    info.packet_id = (uint16_t)((b[0] << 8) | b[1]);
    size_t at = 2;
    bool ok = true;
    while (ok && at < b.size())
    {
        info.filters.push_back(read_string(b, at, ok));
        if (packet.type == 8 && ok)
        {
            if (at >= b.size())
                ok = false;
            else
                info.qos.push_back(b[at++]);
        }
    }
    info.valid = ok && !info.filters.empty();
    return info;
}

std::vector<uint8_t> encode_publish(const std::string &topic, const std::string &payload, uint8_t qos,
                                    uint16_t packet_id, bool dup)
{
    std::vector<uint8_t> body = {(uint8_t)(topic.size() >> 8), (uint8_t)topic.size()};
    body.insert(body.end(), topic.begin(), topic.end());
    if (qos > 0)
    {
        body.push_back((uint8_t)(packet_id >> 8));
        body.push_back((uint8_t)packet_id);
    }
    body.insert(body.end(), payload.begin(), payload.end());
    std::vector<uint8_t> out = {(uint8_t)(0x30 | (dup ? 0x08 : 0x00) | ((qos & 0x03) << 1))};
    const std::vector<uint8_t> length = remaining_length(body.size());
    out.insert(out.end(), length.begin(), length.end());
    out.insert(out.end(), body.begin(), body.end());
    return out;
}

void broker_publish(Peer &p, const std::string &topic, const std::string &payload, uint8_t qos, uint16_t packet_id)
{
    broker_raw(p, encode_publish(topic, payload, qos, packet_id));
}

void broker_raw(Peer &p, const std::vector<uint8_t> &bytes)
{
    peer_send(&p, bytes.data(), bytes.size());
}

bool pubacked(const Peer &p, size_t connection, uint16_t packet_id)
{
    for (const Packet &packet : packets_on(p, connection, 4))
    {
        if (packet.body.size() == 2 && (uint16_t)((packet.body[0] << 8) | packet.body[1]) == packet_id)
            return true;
    }
    return false;
}

std::vector<uint8_t> violation_bytes(Violation violation)
{
    const std::string topic = "plant/line1/cmd";
    std::vector<uint8_t> field = {0x00, (uint8_t)topic.size()};
    field.insert(field.end(), topic.begin(), topic.end());
    switch (violation)
    {
        case BOTH_QOS_BITS:
        {
            std::vector<uint8_t> packet = {0x36, (uint8_t)(field.size() + 3)};
            packet.insert(packet.end(), field.begin(), field.end());
            packet.insert(packet.end(), {0x00, 0x01, 'x'});
            return packet;
        }
        case TOPIC_LENGTH_PAST_PACKET:
        {
            std::vector<uint8_t> packet = {0x30, (uint8_t)(field.size() - 1)};
            packet.insert(packet.end(), field.begin(), field.end() - 1);
            return packet;
        }
        case FIVE_BYTE_REMAINING_LENGTH: return {0x30, 0x80, 0x80, 0x80, 0x80, 0x01, 0x00, 0x01, 'x'};
        case WILDCARD_IN_TOPIC: return encode_publish("plant/#/cmd", "x");
        case SECOND_CONNACK: return {0x20, 0x02, 0x00, 0x00};
        case QOS2_PUBLISH: return encode_publish(topic, "x", 2, 2);
        case DUP_ON_QOS0_PUBLISH: return encode_publish(topic, "x", 0, 0, true);
        case WRONG_TYPE_FOR_STATE: return {0xC0, 0x00};
    }
    return {};
}

std::vector<Packet> publishes(const Peer &p, size_t connection)
{
    std::vector<Packet> out;
    if (connection == 0 || connection > p.connections.size())
        return out;
    for (const Packet &packet : p.connections[connection - 1].packets)
    {
        if (packet.type == 3)
            out.push_back(packet);
    }
    return out;
}

std::vector<Packet> packets_of(const Peer &p, uint8_t type)
{
    std::vector<Packet> out;
    for (const PeerConnection &c : p.connections)
    {
        for (const Packet &packet : c.packets)
        {
            if (packet.type == type)
                out.push_back(packet);
        }
    }
    return out;
}

ConnectInfo parse_connect(const Packet &packet)
{
    ConnectInfo info;
    const std::vector<uint8_t> &b = packet.body;
    size_t at = 0;
    bool ok = packet.type == 1;
    info.protocol = read_string(b, at, ok);
    if (!ok || at + 4 > b.size())
        return info;
    info.level = b[at];
    const uint8_t flags = b[at + 1];
    info.keep_alive_s = (uint16_t)((b[at + 2] << 8) | b[at + 3]);
    at += 4;
    info.clean_session = (flags & 0x02) != 0;
    info.will = (flags & 0x04) != 0;
    info.has_password = (flags & 0x40) != 0;
    info.has_username = (flags & 0x80) != 0;
    info.client_id = read_string(b, at, ok);
    if (info.will)
    {
        read_string(b, at, ok);
        read_string(b, at, ok);
    }
    if (info.has_username)
        info.username = read_string(b, at, ok);
    if (info.has_password)
        info.password = read_string(b, at, ok);
    info.valid = ok && at == b.size();
    return info;
}

PublishInfo parse_publish(const Packet &packet)
{
    PublishInfo info;
    info.qos = (uint8_t)((packet.flags >> 1) & 0x03);
    info.retain = (packet.flags & 0x01) != 0;
    info.dup = (packet.flags & 0x08) != 0;
    const std::vector<uint8_t> &b = packet.body;
    size_t at = 0;
    bool ok = true;
    info.topic = read_string(b, at, ok);
    if (info.qos > 0 && at + 2 <= b.size())
    {
        info.packet_id = (uint16_t)((b[at] << 8) | b[at + 1]);
        at += 2;
    }
    if (at <= b.size())
        info.payload.assign(b.begin() + (long)at, b.end());
    return info;
}

Registrar::Registrar(const char *name, void (*fn)())
{
    tests().push_back(std::make_pair(name, fn));
}

void fail(const char *file, int line, const std::string &message)
{
    g_failed = true;
    printf("FAIL %s:%d: %s\n", file, line, message.c_str());
}

bool failed()
{
    return g_failed;
}

const char *code_name(openplc_mqtt_err code)
{
    switch (code)
    {
        case OPENPLC_MQTT_ERR_OK: return "OPENPLC_MQTT_ERR_OK";
        case OPENPLC_MQTT_ERR_NAME_RESOLUTION: return "OPENPLC_MQTT_ERR_NAME_RESOLUTION";
        case OPENPLC_MQTT_ERR_BROKER_UNREACHABLE: return "OPENPLC_MQTT_ERR_BROKER_UNREACHABLE";
        case OPENPLC_MQTT_ERR_AUTH_REFUSED: return "OPENPLC_MQTT_ERR_AUTH_REFUSED";
        case OPENPLC_MQTT_ERR_CERT_INVALID: return "OPENPLC_MQTT_ERR_CERT_INVALID";
        case OPENPLC_MQTT_ERR_CERT_NAME_UNKNOWN: return "OPENPLC_MQTT_ERR_CERT_NAME_UNKNOWN";
        case OPENPLC_MQTT_ERR_CLIENT_KEY_MISMATCH: return "OPENPLC_MQTT_ERR_CLIENT_KEY_MISMATCH";
        case OPENPLC_MQTT_ERR_CLIENT_CERT_REQUIRES_TLS: return "OPENPLC_MQTT_ERR_CLIENT_CERT_REQUIRES_TLS";
        case OPENPLC_MQTT_ERR_TLS_HANDSHAKE_FAILED: return "OPENPLC_MQTT_ERR_TLS_HANDSHAKE_FAILED";
        case OPENPLC_MQTT_ERR_HOST_NAME_NOT_SUPPORTED: return "OPENPLC_MQTT_ERR_HOST_NAME_NOT_SUPPORTED";
        case OPENPLC_MQTT_ERR_NOT_CONNECTED: return "OPENPLC_MQTT_ERR_NOT_CONNECTED";
        case OPENPLC_MQTT_ERR_TOO_LONG: return "OPENPLC_MQTT_ERR_TOO_LONG";
        case OPENPLC_MQTT_ERR_QUEUE_OVERFLOW: return "OPENPLC_MQTT_ERR_QUEUE_OVERFLOW";
        case OPENPLC_MQTT_ERR_LIMIT_REACHED: return "OPENPLC_MQTT_ERR_LIMIT_REACHED";
        case OPENPLC_MQTT_ERR_SUBSCRIPTION_REFUSED: return "OPENPLC_MQTT_ERR_SUBSCRIPTION_REFUSED";
        case OPENPLC_MQTT_ERR_ACK_TIMEOUT: return "OPENPLC_MQTT_ERR_ACK_TIMEOUT";
        case OPENPLC_MQTT_ERR_PROTOCOL_VIOLATION: return "OPENPLC_MQTT_ERR_PROTOCOL_VIOLATION";
        case OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET: return "OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET";
        case OPENPLC_MQTT_ERR_NOT_AVAILABLE_IN_SIMULATOR: return "OPENPLC_MQTT_ERR_NOT_AVAILABLE_IN_SIMULATOR";
        case OPENPLC_MQTT_ERR_CONNECTION_LOST: return "OPENPLC_MQTT_ERR_CONNECTION_LOST";
        case OPENPLC_MQTT_ERR_CONNECT_REFUSED: return "OPENPLC_MQTT_ERR_CONNECT_REFUSED";
        case OPENPLC_MQTT_ERR_INVALID_INPUT: return "OPENPLC_MQTT_ERR_INVALID_INPUT";
    }
    return "unknown code";
}

std::string code_names(const std::vector<openplc_mqtt_err> &codes)
{
    std::string out;
    for (openplc_mqtt_err code : codes)
        out += (out.empty() ? "" : ", ") + std::string(code_name(code));
    return out.empty() ? "none" : out;
}

bool reported(const std::vector<openplc_mqtt_err> &codes, openplc_mqtt_err code)
{
    return std::find(codes.begin(), codes.end(), code) != codes.end();
}

}

/** The harness clock in ms, as the firmware reads it. */
extern "C" unsigned long millis(void)
{
    return (unsigned long)(harness::now_us() / 1000u);
}

/** The harness clock in microseconds, as the firmware reads it. */
extern "C" unsigned long micros(void)
{
    return (unsigned long)harness::now_us();
}

/** A blocking wait: the loop holds for `ms` of harness time. */
extern "C" void delay(unsigned long ms)
{
    harness::advance_ms((uint32_t)ms);
}

/** A blocking wait of `us` microseconds, rounded up to whole ms of harness time. */
extern "C" void delayMicroseconds(unsigned int us)
{
    harness::advance_ms((us + 999u) / 1000u);
}

/** Nothing else runs on the host. */
extern "C" void yield(void)
{
}

HarnessSerial Serial;
SPIClass SPI;

void HarnessSerial::begin(unsigned long)
{
}

void HarnessSerial::begin(unsigned long, uint16_t)
{
}

void HarnessSerial::end()
{
}

int HarnessSerial::available(void)
{
    return 0;
}

int HarnessSerial::peek(void)
{
    return -1;
}

int HarnessSerial::read(void)
{
    return -1;
}

void HarnessSerial::flush(void)
{
}

size_t HarnessSerial::write(uint8_t byte)
{
    harness::Lock lock;
    harness::serial_output.push_back((char)byte);
    return 1;
}

HarnessSerial::operator bool()
{
    return true;
}

/** The PLC state the test set. */
uint8_t runtime_get_plc_state(void)
{
    return harness::plc_state;
}

/** No located variable: the Modbus groups of the harness bind no image slot. */
void *openplc_image_slot(openplc_image_area_t, uint16_t, uint8_t *width)
{
    *width = 0;
    return NULL;
}

/** No located bit either. */
uint8_t *openplc_image_bit(openplc_image_area_t, uint16_t)
{
    return NULL;
}

/** On-wire length (slave id, PDU, CRC) of the response to a read of holding registers, the only function used here. */
int32_t mb_pdu_response_len(uint8_t fc, uint16_t quantity)
{
    return fc == 3 ? 5 + 2 * (int32_t)quantity : -1;
}

/** Lists the tests with --list, or runs the one named; returns 0 when it passed. */
int harness_main(int argc, char **argv)
{
    harness::set_loop_thread();
    if (argc == 2 && strcmp(argv[1], "--list") == 0)
    {
        for (const auto &test : harness::tests())
            printf("%s\n", test.first);
        return 0;
    }
    if (argc != 2)
    {
        fprintf(stderr, "usage: %s --list | <test>\n", argv[0]);
        return 2;
    }
    for (const auto &test : harness::tests())
    {
        if (strcmp(argv[1], test.first) == 0)
        {
            test.second();
            if (harness::failed())
                return 1;
            printf("ok %s\n", test.first);
            return 0;
        }
    }
    fprintf(stderr, "unknown test %s\n", argv[1]);
    return 2;
}
