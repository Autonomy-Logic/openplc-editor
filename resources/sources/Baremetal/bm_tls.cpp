// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®

#include "bm_tls.h"

#if BM_TLS_ENABLED

#include <string.h>

#include <mbedtls/asn1.h>
#include <mbedtls/net_sockets.h>
#include <mbedtls/ssl.h>
#include <mbedtls/x509_crt.h>

#include "bm_stream_plain.h"
#include "bm_tls_worker.h"
#include "project_certs.h"

namespace bm_tls {

namespace {

/** Key exchange groups offered, X25519 first. */
const uint16_t GROUPS[] = {
    MBEDTLS_SSL_IANA_TLS_GROUP_X25519,
    MBEDTLS_SSL_IANA_TLS_GROUP_SECP256R1,
    MBEDTLS_SSL_IANA_TLS_GROUP_NONE,
};

/** Tag of an iPAddress subjectAltName. */
const unsigned char SAN_IP_ADDRESS_TAG = MBEDTLS_ASN1_CONTEXT_SPECIFIC | 7;

const uint32_t SECONDS_PER_DAY = 86400u;

/** Where a TLS transport is in its life. */
enum Phase : uint8_t
{
    TLS_IDLE,
    TLS_TCP,
    /** TCP is open and the session is set up; waiting for the worker to take the handshake. */
    TLS_QUEUED,
    /** The worker owns the session and its connection. */
    TLS_HANDSHAKE,
    TLS_OPEN,
    TLS_FAILED,
    /** Closed during its handshake: waiting for the worker to give the session back. */
    TLS_REAPING
};

/** PROJECT_CERTS_TIME_FLOOR as a UTC calendar time. */
mbedtls_x509_time time_floor()
{
    const uint32_t seconds = (uint32_t)PROJECT_CERTS_TIME_FLOOR;
    const uint32_t days = seconds / SECONDS_PER_DAY;
    const uint32_t of_day = seconds % SECONDS_PER_DAY;
    const uint32_t z = days + 719468u;
    const uint32_t era = z / 146097u;
    const uint32_t doe = z - era * 146097u;
    const uint32_t yoe = (doe - doe / 1460u + doe / 36524u - doe / 146096u) / 365u;
    const uint32_t doy = doe - (365u * yoe + yoe / 4u - yoe / 100u);
    const uint32_t mp = (5u * doy + 2u) / 153u;
    const uint32_t month = mp < 10u ? mp + 3u : mp - 9u;
    mbedtls_x509_time t;
    t.year = (int)(yoe + era * 400u + (month <= 2u ? 1u : 0u));
    t.mon = (int)month;
    t.day = (int)(doy - (153u * mp + 2u) / 5u + 1u);
    t.hour = (int)(of_day / 3600u);
    t.min = (int)(of_day % 3600u / 60u);
    t.sec = (int)(of_day % 60u);
    return t;
}

/** Whether `a` is strictly earlier than `b`, both in UTC. */
bool time_before(const mbedtls_x509_time& a, const mbedtls_x509_time& b)
{
    const int left[6] = {a.year, a.mon, a.day, a.hour, a.min, a.sec};
    const int right[6] = {b.year, b.mon, b.day, b.hour, b.min, b.sec};
    for (int i = 0; i < 6; i++)
    {
        if (left[i] != right[i])
            return left[i] < right[i];
    }
    return false;
}

/** Whether `crt` carries an iPAddress subjectAltName equal to `ip`; the common name is never read. */
bool has_ip_san(const mbedtls_x509_crt& crt, const uint8_t ip[4])
{
    for (const mbedtls_x509_sequence* name = &crt.subject_alt_names; name != NULL; name = name->next)
    {
        if (name->buf.tag == SAN_IP_ADDRESS_TAG && name->buf.len == 4 && memcmp(name->buf.p, ip, 4) == 0)
            return true;
    }
    return false;
}

/** Index of the project certificate named `name` (`len` bytes), or PROJECT_CERTS_COUNT when the list holds none. */
size_t find_cert(const char* name, size_t len)
{
    for (size_t i = 0; i < (size_t)PROJECT_CERTS_COUNT; i++)
    {
        if (project_certs[i].name_len == len && memcmp(project_certs[i].name, name, len) == 0)
            return i;
    }
    return (size_t)PROJECT_CERTS_COUNT;
}

/** Adds each DER certificate of `entry`, in order, to `chain` without copying it; false when one does not parse. */
bool parse_chain(mbedtls_x509_crt* chain, const project_cert_der& entry)
{
    const unsigned char* p = entry.der;
    const unsigned char* const end = entry.der + entry.der_len;
    if (p == end)
        return false;
    while (p < end)
    {
        unsigned char* cursor = const_cast<unsigned char*>(p);
        size_t body = 0;
        if (mbedtls_asn1_get_tag(&cursor, end, &body, MBEDTLS_ASN1_CONSTRUCTED | MBEDTLS_ASN1_SEQUENCE) != 0)
            return false;
        const size_t whole = (size_t)(cursor - p) + body;
        if (mbedtls_x509_crt_parse_der_nocopy(chain, p, whole) != 0)
            return false;
        p += whole;
    }
    return true;
}

/** BIO send over a connection's socket, without closing it on an error. */
int bio_send(void* context, const unsigned char* buf, size_t len)
{
    const int32_t sent = static_cast<bm_net::Connection*>(context)->send_now(buf, len);
    if (sent > 0)
        return (int)sent;
    return sent == 0 ? MBEDTLS_ERR_SSL_WANT_WRITE : MBEDTLS_ERR_NET_SEND_FAILED;
}

/** BIO receive over a connection's socket, without closing it on an error or the end of the stream. */
int bio_recv(void* context, unsigned char* buf, size_t len)
{
    const int got = static_cast<bm_net::Connection*>(context)->recv_now(buf, len);
    if (got > 0)
        return got;
    return got == 0 ? MBEDTLS_ERR_SSL_WANT_READ : MBEDTLS_ERR_NET_CONN_RESET;
}

/** A Transport over its own TCP connection with TLS 1.2: the handshake on the worker, the records on the loop. */
class TlsTransport : public bm_stream::Transport
{
public:
    TlsTransport()
        : phase_(TLS_IDLE), error_(OPENPLC_MQTT_ERR_BROKER_UNREACHABLE), ca_entry_(0),
          parsed_entry_((size_t)PROJECT_CERTS_COUNT), configured_(false),
          ssl_ready_(false), pending_len_(0)
    {
        memset(ip_, 0, sizeof ip_);
        mbedtls_ssl_config_init(&conf_);
        mbedtls_ssl_init(&ssl_);
        mbedtls_x509_crt_init(&ca_);
    }

    /** Trusts project certificate `entry` from the next open() on: CERT_INVALID when mbedTLS cannot parse it. The
     *  parsed chain is kept across attempts; while the worker owns the session, it is checked on a copy and parsed
     *  again at the next open(). */
    openplc_mqtt_err trust(size_t entry)
    {
        ca_entry_ = entry;
        if (entry == parsed_entry_)
            return OPENPLC_MQTT_ERR_OK;
        if (phase_ == TLS_HANDSHAKE || phase_ == TLS_REAPING)
        {
            mbedtls_x509_crt chain;
            mbedtls_x509_crt_init(&chain);
            const bool parsed = parse_chain(&chain, project_certs[entry]);
            mbedtls_x509_crt_free(&chain);
            return parsed ? OPENPLC_MQTT_ERR_OK : OPENPLC_MQTT_ERR_CERT_INVALID;
        }
        return parse_anchor() ? OPENPLC_MQTT_ERR_OK : OPENPLC_MQTT_ERR_CERT_INVALID;
    }

    bm_stream::OpenResult open(const uint8_t ip[4], uint16_t port, uint32_t timeout_ms) override
    {
        if (phase_ == TLS_REAPING && !reap())
            return bm_stream::OPEN_DENIED;
        release();
        phase_ = TLS_IDLE;
        if (!configure())
        {
            error_ = OPENPLC_MQTT_ERR_TLS_HANDSHAKE_FAILED;
            return bm_stream::OPEN_FAILED;
        }
        const bm_stream::OpenResult opened = tcp_.open(ip, port, timeout_ms);
        if (opened != bm_stream::OPEN_STARTED)
        {
            error_ = OPENPLC_MQTT_ERR_BROKER_UNREACHABLE;
            return opened;
        }
        if (parsed_entry_ != ca_entry_ && !parse_anchor())
        {
            release();
            error_ = OPENPLC_MQTT_ERR_CERT_INVALID;
            return bm_stream::OPEN_FAILED;
        }
        memcpy(ip_, ip, sizeof ip_);
        phase_ = TLS_TCP;
        return bm_stream::OPEN_STARTED;
    }

    bm_stream::StreamState poll() override
    {
        switch (phase_)
        {
            case TLS_TCP:
            {
                const bm_stream::StreamState tcp = tcp_.poll();
                if (tcp == bm_stream::STREAM_CONNECTING)
                    return bm_stream::STREAM_CONNECTING;
                if (tcp != bm_stream::STREAM_OPEN)
                    return fail(OPENPLC_MQTT_ERR_BROKER_UNREACHABLE);
                if (!setup_session())
                    return fail(OPENPLC_MQTT_ERR_TLS_HANDSHAKE_FAILED);
                phase_ = TLS_QUEUED;
                return hand_over();
            }
            case TLS_QUEUED:
                return hand_over();
            case TLS_HANDSHAKE:
                return follow_handshake();
            case TLS_OPEN:
                return bm_stream::STREAM_OPEN;
            case TLS_FAILED:
                return bm_stream::STREAM_FAILED;
            default:
                return bm_stream::STREAM_CLOSED;
        }
    }

    int32_t read(uint8_t* buf, size_t cap) override
    {
        if (phase_ != TLS_OPEN)
            return -1;
        if (cap == 0)
            return 0;
        const int got = mbedtls_ssl_read(&ssl_, buf, cap);
        if (got > 0)
            return got;
        if (got == MBEDTLS_ERR_SSL_WANT_READ || got == MBEDTLS_ERR_SSL_WANT_WRITE)
            return 0;
        return -1;
    }

    int32_t send_some(const uint8_t* buf, size_t len) override
    {
        if (phase_ != TLS_OPEN)
            return -1;
        if (len == 0)
            return 0;
        size_t chunk = pending_len_;
        if (chunk == 0)
        {
            const int max = mbedtls_ssl_get_max_out_record_payload(&ssl_);
            chunk = max > 0 && len > (size_t)max ? (size_t)max : len;
        }
        const int sent = mbedtls_ssl_write(&ssl_, buf, chunk);
        if (sent > 0)
        {
            pending_len_ = 0;
            return sent;
        }
        if (sent == MBEDTLS_ERR_SSL_WANT_WRITE || sent == MBEDTLS_ERR_SSL_WANT_READ)
        {
            pending_len_ = chunk;
            return 0;
        }
        return -1;
    }

    void close() override
    {
        if (phase_ == TLS_HANDSHAKE)
        {
            bm_tls_worker::cancel();
            phase_ = TLS_REAPING;
        }
        if (phase_ == TLS_REAPING)
        {
            reap();
            return;
        }
        if (phase_ == TLS_OPEN)
            mbedtls_ssl_close_notify(&ssl_);
        release();
        phase_ = TLS_IDLE;
    }

    openplc_mqtt_err open_error() const override { return error_; }

    /** Closes a connection closed during its handshake once the worker gave it back; true when it did. */
    bool reap()
    {
        openplc_mqtt_err code;
        if (bm_tls_worker::poll(&code) == bm_tls_worker::JOB_PENDING)
            return false;
        release();
        phase_ = TLS_IDLE;
        return true;
    }

    /** Whether the transport waits for the worker to give its session back. */
    bool reaping() const { return phase_ == TLS_REAPING; }

private:
    /** Fills the client configuration once: TLS 1.2 at least, the broker verified against `ca_` only. */
    bool configure()
    {
        if (configured_)
            return true;
        if (mbedtls_ssl_config_defaults(&conf_, MBEDTLS_SSL_IS_CLIENT, MBEDTLS_SSL_TRANSPORT_STREAM,
                                        MBEDTLS_SSL_PRESET_DEFAULT) != 0)
            return false;
        mbedtls_ssl_conf_min_tls_version(&conf_, MBEDTLS_SSL_VERSION_TLS1_2);
        mbedtls_ssl_conf_authmode(&conf_, MBEDTLS_SSL_VERIFY_REQUIRED);
        mbedtls_ssl_conf_ca_chain(&conf_, &ca_, NULL);
        mbedtls_ssl_conf_groups(&conf_, GROUPS);
        mbedtls_ssl_conf_verify(&conf_, verify_broker, this);
        configured_ = true;
        return true;
    }

    /** Parses project certificate `ca_entry_` as the trust anchor, replacing the one parsed before; false when it does
     *  not parse, leaving none. */
    bool parse_anchor()
    {
        mbedtls_x509_crt_free(&ca_);
        mbedtls_x509_crt_init(&ca_);
        if (parse_chain(&ca_, project_certs[ca_entry_]))
        {
            parsed_entry_ = ca_entry_;
            return true;
        }
        mbedtls_x509_crt_free(&ca_);
        mbedtls_x509_crt_init(&ca_);
        parsed_entry_ = (size_t)PROJECT_CERTS_COUNT;
        return false;
    }

    /** Sets the session up over the open TCP connection, with mbedTLS's own name check off; the worker draws its
     *  randomness from the handshake on. */
    bool setup_session()
    {
        mbedtls_ssl_conf_rng(&conf_, bm_tls_worker::task_random, bm_tls_worker::worker_rng());
        mbedtls_ssl_init(&ssl_);
        ssl_ready_ = true;
        if (mbedtls_ssl_setup(&ssl_, &conf_) != 0 || mbedtls_ssl_set_hostname(&ssl_, NULL) != 0)
            return false;
        mbedtls_ssl_set_bio(&ssl_, &tcp_.connection(), bio_send, bio_recv, NULL);
        return true;
    }

    /** Hands the handshake to the worker when it is free; the session stays the loop's until then. */
    bm_stream::StreamState hand_over()
    {
        if (!bm_tls_worker::ready())
            return fail(OPENPLC_MQTT_ERR_TLS_HANDSHAKE_FAILED);
        const bm_tls_worker::Job job = {handshake_step, this};
        if (!bm_tls_worker::start(job))
            return bm_stream::STREAM_CONNECTING;
        phase_ = TLS_HANDSHAKE;
        return follow_handshake();
    }

    /** Takes the handshake's outcome when the worker reports one. */
    bm_stream::StreamState follow_handshake()
    {
        openplc_mqtt_err code;
        const bm_tls_worker::JobState state = bm_tls_worker::poll(&code);
        if (state == bm_tls_worker::JOB_PENDING)
            return bm_stream::STREAM_CONNECTING;
        if (state == bm_tls_worker::JOB_FAILED)
            return fail(code);
        mbedtls_ssl_conf_rng(&conf_, bm_tls_worker::task_random, bm_tls_worker::loop_rng());
        phase_ = TLS_OPEN;
        return bm_stream::STREAM_OPEN;
    }

    /** Ends the attempt with `code`, closing the session and the connection. */
    bm_stream::StreamState fail(openplc_mqtt_err code)
    {
        release();
        error_ = code;
        phase_ = TLS_FAILED;
        return bm_stream::STREAM_FAILED;
    }

    /** Frees the session and the connection; the parsed trust anchor stays. */
    void release()
    {
        if (ssl_ready_)
        {
            mbedtls_ssl_free(&ssl_);
            ssl_ready_ = false;
        }
        tcp_.close();
        pending_len_ = 0;
    }

    /** One handshake step on the worker: certificate failures give CERT_INVALID, others TLS_HANDSHAKE_FAILED. */
    static bm_tls_worker::StepResult handshake_step(void* context, openplc_mqtt_err* code)
    {
        TlsTransport* const self = static_cast<TlsTransport*>(context);
        const int r = mbedtls_ssl_handshake(&self->ssl_);
        if (r == 0)
            return bm_tls_worker::STEP_DONE;
        if (r == MBEDTLS_ERR_SSL_WANT_READ || r == MBEDTLS_ERR_SSL_WANT_WRITE)
            return bm_tls_worker::STEP_AGAIN;
        *code = r == MBEDTLS_ERR_X509_CERT_VERIFY_FAILED || r == MBEDTLS_ERR_SSL_BAD_CERTIFICATE
                    ? OPENPLC_MQTT_ERR_CERT_INVALID
                    : OPENPLC_MQTT_ERR_TLS_HANDSHAKE_FAILED;
        return bm_tls_worker::STEP_FAILED;
    }

    /** Broker verification: trust stays mbedTLS's, the leaf needs an IP SAN equal to the address dialled, and a chain
     *  certificate whose notAfter is before PROJECT_CERTS_TIME_FLOOR is refused; notBefore is never checked. */
    static int verify_broker(void* context, mbedtls_x509_crt* crt, int depth, uint32_t* flags)
    {
        const TlsTransport* const self = static_cast<const TlsTransport*>(context);
        *flags &= ~(uint32_t)(MBEDTLS_X509_BADCERT_EXPIRED | MBEDTLS_X509_BADCERT_FUTURE);
        if (time_before(crt->valid_to, time_floor()))
            *flags |= MBEDTLS_X509_BADCERT_EXPIRED;
        if (depth == 0 && !has_ip_san(*crt, self->ip_))
            *flags |= MBEDTLS_X509_BADCERT_CN_MISMATCH;
        return 0;
    }

    Phase phase_;
    openplc_mqtt_err error_;
    size_t ca_entry_;
    /** The entry `ca_` holds parsed, PROJECT_CERTS_COUNT for none. */
    size_t parsed_entry_;
    bool configured_;
    bool ssl_ready_;
    /** Length of a record mbedtls_ssl_write() took but could not send whole yet; the next write repeats it. */
    size_t pending_len_;
    uint8_t ip_[4];
    bm_stream::PlainTransport tcp_;
    mbedtls_ssl_config conf_;
    mbedtls_ssl_context ssl_;
    mbedtls_x509_crt ca_;
};

TlsTransport g_tls[MQTT_MAX_CONNECTIONS];

}

openplc_mqtt_err select_ca(uint8_t index, const char* name, size_t len)
{
    const size_t entry = find_cert(name, len);
    if (entry == (size_t)PROJECT_CERTS_COUNT)
        return OPENPLC_MQTT_ERR_CERT_NAME_UNKNOWN;
    return g_tls[index].trust(entry);
}

bm_stream::Transport& transport(uint8_t index)
{
    return g_tls[index];
}

void service()
{
    for (uint8_t i = 0; i < MQTT_MAX_CONNECTIONS; i++)
    {
        if (g_tls[i].reaping())
            g_tls[i].reap();
    }
}

uint32_t handshakes_completed()
{
    return bm_tls_worker::completed();
}

uint32_t max_handshakes_in_progress()
{
    return bm_tls_worker::max_pending();
}

void reset_counts()
{
    bm_tls_worker::reset_counts();
}

}

#endif
