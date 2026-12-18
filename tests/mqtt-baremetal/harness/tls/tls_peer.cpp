// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®

#include "tls_peer.h"

#include <stdlib.h>
#include <string.h>

#include <algorithm>
#include <deque>
#include <memory>

#include "mbedtls/ctr_drbg.h"
#include "mbedtls/pk.h"
#include "mbedtls/ssl.h"
#include "mbedtls/x509_crt.h"
#include "tls_watch.h"

namespace harness {

namespace {

/** Fixed bytes for the server's generator, so the server side of every run is the same. */
int fixed_entropy(void *, unsigned char *out, size_t len)
{
    for (size_t i = 0; i < len; i++)
        out[i] = (unsigned char)(0xA5 ^ i);
    return 0;
}

/** The PKI file `name`, from the directory run.mjs names in MQTT_BAREMETAL_PKI. */
std::string pki_file(const std::string &name)
{
    const char *dir = getenv("MQTT_BAREMETAL_PKI");
    return std::string(dir == nullptr ? "" : dir) + "/" + name;
}

/** The recording TLS server of one peer, across its connections. */
class TlsLayer : public PeerLayer
{
public:
    explicit TlsLayer(const TlsPeerOptions &options) : options_(options)
    {
        mbedtls_ssl_config_init(&conf_);
        mbedtls_ssl_init(&ssl_);
        mbedtls_x509_crt_init(&chain_);
        mbedtls_pk_init(&key_);
        mbedtls_ctr_drbg_init(&drbg_);
        const char personal[] = "harness tls server";
        ok_ = mbedtls_ctr_drbg_seed(&drbg_, fixed_entropy, nullptr, (const unsigned char *)personal,
                                    sizeof personal) == 0;
        const std::string cert = options.profile == "server-intermediate" ? "server-intermediate-chain.crt"
                                                                          : options.profile + ".crt";
        ok_ = ok_ && mbedtls_x509_crt_parse_file(&chain_, pki_file(cert).c_str()) == 0;
        ok_ = ok_ && mbedtls_pk_parse_keyfile(&key_, pki_file(options.profile + ".key").c_str(), nullptr,
                                              mbedtls_ctr_drbg_random, &drbg_) == 0;
        ok_ = ok_ && mbedtls_ssl_config_defaults(&conf_, MBEDTLS_SSL_IS_SERVER, MBEDTLS_SSL_TRANSPORT_STREAM,
                                                 MBEDTLS_SSL_PRESET_DEFAULT) == 0;
        if (ok_)
        {
            mbedtls_ssl_conf_rng(&conf_, mbedtls_ctr_drbg_random, &drbg_);
            mbedtls_ssl_conf_authmode(&conf_, MBEDTLS_SSL_VERIFY_NONE);
        }
        ok_ = ok_ && mbedtls_ssl_conf_own_cert(&conf_, &chain_, &key_) == 0;
        ok_ = ok_ && __real_mbedtls_ssl_setup(&ssl_, &conf_) == 0;
        if (!ok_)
            fail(__FILE__, __LINE__, "the TLS server could not load " + options.profile + " from MQTT_BAREMETAL_PKI");
    }

    /** Frees every mbedTLS object of the server, its context through the unwrapped free. */
    ~TlsLayer() override
    {
        __real_mbedtls_ssl_free(&ssl_);
        mbedtls_ssl_config_free(&conf_);
        mbedtls_x509_crt_free(&chain_);
        mbedtls_pk_free(&key_);
        mbedtls_ctr_drbg_free(&drbg_);
    }

    TlsLayer(const TlsLayer &) = delete;
    TlsLayer &operator=(const TlsLayer &) = delete;

    void established(Peer &p) override
    {
        peer_ = &p;
        in_.clear();
        delay_ms_ = 0;
        reset_done_ = false;
        records_.push_back(TlsConnectionRecord());
        if (ok_)
        {
            __real_mbedtls_ssl_session_reset(&ssl_);
            mbedtls_ssl_set_bio(&ssl_, this, send_cb, recv_cb, nullptr);
        }
    }

    void wire_in(Peer &p, const uint8_t *buf, size_t len) override
    {
        peer_ = &p;
        in_.insert(in_.end(), buf, buf + len);
        TlsConnectionRecord &record = records_.back();
        record.client_hello = true;
        if (ok_ && !options_.silent)
            pump(record);
    }

    void app_out(Peer &p, const uint8_t *buf, size_t len, uint32_t delay_ms) override
    {
        peer_ = &p;
        if (!ok_ || records_.empty() || !records_.back().handshake_done)
            return;
        delay_ms_ = delay_ms;
        size_t written = 0;
        while (written < len)
        {
            const int n = mbedtls_ssl_write(&ssl_, buf + written, len - written);
            if (n <= 0)
                break;
            written += (size_t)n;
        }
        delay_ms_ = 0;
    }

    void taken(Peer &p) override
    {
        if (records_.empty())
            return;
        const TlsConnectionRecord &record = records_.back();
        if (options_.reset_after_first_flight && record.first_flight_sent && !record.handshake_done && !reset_done_ &&
            p.to_client.empty())
        {
            reset_done_ = true;
            peer_reset(&p);
        }
    }

    std::vector<TlsConnectionRecord> records() const { return records_; }

private:
    /** Advances the handshake over what the client sent, then reads application data into the broker script. */
    void pump(TlsConnectionRecord &record)
    {
        for (;;)
        {
            if (!record.handshake_done)
            {
                if (record.handshake_failed)
                    return;
                delay_ms_ = record.first_flight_sent ? 0 : options_.first_flight_delay_ms;
                const size_t out_before = out_bytes_;
                const int r = __real_mbedtls_ssl_handshake(&ssl_);
                delay_ms_ = 0;
                if (out_bytes_ > out_before)
                    record.first_flight_sent = true;
                if (r == 0)
                {
                    record.handshake_done = true;
                    record.version = (int)mbedtls_ssl_get_version_number(&ssl_);
                    continue;
                }
                if (r != MBEDTLS_ERR_SSL_WANT_READ && r != MBEDTLS_ERR_SSL_WANT_WRITE)
                    record.handshake_failed = true;
                return;
            }
            unsigned char plain[2048];
            const int n = mbedtls_ssl_read(&ssl_, plain, sizeof plain);
            if (n <= 0)
                return;
            peer_app_in(peer_, plain, (size_t)n);
        }
    }

    static int send_cb(void *ctx, const unsigned char *buf, size_t len)
    {
        TlsLayer *self = (TlsLayer *)ctx;
        peer_send_raw(self->peer_, buf, len, self->delay_ms_);
        self->out_bytes_ += len;
        return (int)len;
    }

    static int recv_cb(void *ctx, unsigned char *buf, size_t len)
    {
        TlsLayer *self = (TlsLayer *)ctx;
        if (self->in_.empty())
            return MBEDTLS_ERR_SSL_WANT_READ;
        const size_t n = std::min(len, self->in_.size());
        std::copy(self->in_.begin(), self->in_.begin() + (long)n, buf);
        self->in_.erase(self->in_.begin(), self->in_.begin() + (long)n);
        return (int)n;
    }

    TlsPeerOptions options_;
    bool ok_ = false;
    mbedtls_ssl_config conf_;
    mbedtls_ssl_context ssl_;
    mbedtls_x509_crt chain_;
    mbedtls_pk_context key_;
    mbedtls_ctr_drbg_context drbg_;
    Peer *peer_ = nullptr;
    std::deque<uint8_t> in_;
    uint32_t delay_ms_ = 0;
    size_t out_bytes_ = 0;
    bool reset_done_ = false;
    std::vector<TlsConnectionRecord> records_;
};

/** Every TLS server of the test; they live until the test process ends, and the exit frees them. */
std::deque<std::unique_ptr<TlsLayer>> &layers()
{
    static std::deque<std::unique_ptr<TlsLayer>> all;
    return all;
}

}

Peer &tls_broker(uint8_t a, uint8_t b, uint8_t c, uint8_t d, uint16_t port, const TlsPeerOptions &options,
                 const BrokerScript &script)
{
    Lock lock;
    Peer &p = broker(a, b, c, d, port, script);
    layers().push_back(std::unique_ptr<TlsLayer>(new TlsLayer(options)));
    p.layer = layers().back().get();
    return p;
}

std::vector<TlsConnectionRecord> tls_records(const Peer &p)
{
    Lock lock;
    const TlsLayer *layer = dynamic_cast<const TlsLayer *>(p.layer);
    return layer == nullptr ? std::vector<TlsConnectionRecord>() : layer->records();
}

bool wire_contains(const Peer &p, const std::string &needle)
{
    Lock lock;
    for (const PeerConnection &c : p.connections)
    {
        if (std::search(c.raw.begin(), c.raw.end(), needle.begin(), needle.end()) != c.raw.end())
            return true;
    }
    return false;
}

size_t application_bytes(const Peer &p)
{
    Lock lock;
    size_t total = 0;
    for (const PeerConnection &c : p.connections)
        total += c.received.size();
    return total;
}

}
