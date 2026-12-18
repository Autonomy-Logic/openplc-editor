#ifndef TLS_WORKER_H
#define TLS_WORKER_H

#include <Arduino.h>
#include <atomic>
#include <errno.h>
#include <fcntl.h>
#include <string.h>

#include <esp_random.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <lwip/sockets.h>

#include <mbedtls/asn1.h>
#include <mbedtls/ctr_drbg.h>
#include <mbedtls/net_sockets.h>
#include <mbedtls/ssl.h>
#include <mbedtls/x509_crt.h>
#if defined(MBEDTLS_PSA_CRYPTO_C)
#include <psa/crypto.h>
#endif

#include "spsc_slots.h"

namespace spike {

constexpr uint8_t kConnections = 2;
constexpr uint16_t kTlsPort = 8883;
constexpr uint32_t kWorkerStackBytes = 8192;
constexpr UBaseType_t kWorkerPriority = 2;
constexpr BaseType_t kWorkerCore = 0;
constexpr uint32_t kConnectTimeoutMs = 5000;
constexpr uint32_t kHandshakeTimeoutMs = 15000;
constexpr uint32_t kSocketWaitSliceMs = 100;
constexpr unsigned char kSanIpAddressTag = MBEDTLS_ASN1_CONTEXT_SPECIFIC | 7;

/** Broker address, build time and trusted CA, fixed by the loop task before the worker starts and read-only after. */
struct BenchSettings
{
    uint8_t broker_ip[4];
    const char* broker_ip_text;
    mbedtls_x509_time build_time;
    const char* ca_pem;
    size_t ca_pem_size;
};

/** What the loop asks the worker to do: a stock-mbedTLS probe handshake, or connect or disconnect a TLS link. */
enum class JobKind : uint8_t
{
    Probe,
    Connect,
    Disconnect
};

/** One job, handed from the loop task to the worker through the job slots. */
struct Job
{
    JobKind kind;
    uint8_t link;
};

/** What a worker result reports. */
enum class ResultKind : uint8_t
{
    Ready,
    SetupFailed,
    Probed,
    Connected,
    ConnectFailed,
    Disconnected
};

/** Where a setup, probe or connect stopped: nowhere, or the step that failed. */
enum class Stage : uint8_t
{
    None,
    Drbg,
    CaParse,
    CaCount,
    Config,
    Tcp,
    Session,
    Handshake,
    Timeout
};

/** One result, handed from the worker back to the loop task through the result slots. `version` and `suite` point
 *  to mbedTLS's static names. */
struct Result
{
    ResultKind kind;
    uint8_t link;
    Stage stage;
    int32_t code;
    uint32_t verify_flags;
    uint32_t handshake_us;
    const char* version;
    const char* suite;
};

/** A CTR-DRBG owned by one task, seeded from the hardware RNG; a draw from any other task is refused and counted. */
struct TaskRng
{
    TaskHandle_t owner;
    mbedtls_ctr_drbg_context drbg;
};

/** One TLS connection over a raw non-blocking lwIP socket. */
struct TlsLink
{
    int fd;
    bool up;
    mbedtls_ssl_context ssl;
};

/** Everything mbedTLS the worker owns: its DRBG, the trusted CA, the broker-policy and stock configurations and the links. */
struct Worker
{
    TaskRng rng;
    mbedtls_x509_crt ca;
    mbedtls_ssl_config sec08_conf;
    mbedtls_ssl_config stock_conf;
    TlsLink links[kConnections];
    TlsLink probe;
};

BenchSettings g_settings;
TaskHandle_t g_loop_task = nullptr;
TaskHandle_t g_worker_task = nullptr;
SpscSlots<Job, 8> g_jobs;
SpscSlots<Result, 8> g_results;
std::atomic<uint32_t> g_tls_calls_on_loop{0};
std::atomic<uint32_t> g_rng_draws_off_owner{0};
Worker g_worker;

const uint16_t kGroups[] = {
    MBEDTLS_SSL_IANA_TLS_GROUP_X25519,
    MBEDTLS_SSL_IANA_TLS_GROUP_SECP256R1,
    MBEDTLS_SSL_IANA_TLS_GROUP_NONE,
};

/** Counts a TLS entry (handshake call or BIO call) made on the loop task; the bench requires zero. */
void note_tls_call()
{
    if (xTaskGetCurrentTaskHandle() == g_loop_task)
        g_tls_calls_on_loop.fetch_add(1, std::memory_order_relaxed);
}

/** CTR-DRBG entropy source: the ESP32 hardware RNG. */
int hardware_entropy(void* unused, unsigned char* out, size_t len)
{
    (void)unused;
    esp_fill_random(out, len);
    return 0;
}

/** mbedTLS RNG callback: draws from the calling task's own DRBG and refuses a draw from another task. */
int task_rng(void* context, unsigned char* out, size_t len)
{
    TaskRng* const rng = static_cast<TaskRng*>(context);
    if (xTaskGetCurrentTaskHandle() != rng->owner)
    {
        g_rng_draws_off_owner.fetch_add(1, std::memory_order_relaxed);
        return MBEDTLS_ERR_CTR_DRBG_ENTROPY_SOURCE_FAILED;
    }
    return mbedtls_ctr_drbg_random(&rng->drbg, out, len);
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

/** Whether the certificate carries an iPAddress subjectAltName equal to `ip`; the common name is never read. */
bool has_ip_san(const mbedtls_x509_crt& crt, const uint8_t ip[4])
{
    for (const mbedtls_x509_sequence* name = &crt.subject_alt_names; name != nullptr; name = name->next)
    {
        if (name->buf.tag == kSanIpAddressTag && name->buf.len == 4 && memcmp(name->buf.p, ip, 4) == 0)
            return true;
    }
    return false;
}

/** Prototype broker verify callback: trust stays mbedTLS's (only the compiled-in CA), the leaf needs an IP SAN equal
 *  to the broker address, any chain certificate whose notAfter is before the build time is refused, notBefore and
 *  the board clock are ignored. */
int sec08_verify(void* context, mbedtls_x509_crt* crt, int depth, uint32_t* flags)
{
    const BenchSettings* const settings = static_cast<const BenchSettings*>(context);
    *flags &= ~(MBEDTLS_X509_BADCERT_EXPIRED | MBEDTLS_X509_BADCERT_FUTURE);
    if (time_before(crt->valid_to, settings->build_time))
        *flags |= MBEDTLS_X509_BADCERT_EXPIRED;
    if (depth == 0 && !has_ip_san(*crt, settings->broker_ip))
        *flags |= MBEDTLS_X509_BADCERT_CN_MISMATCH;
    return 0;
}

/** Stock-mbedTLS probe verify callback: keeps every mbedTLS verdict, name matching included, and drops only the
 *  validity-period flags, which the board's unset clock would raise on every certificate. */
int stock_verify(void* unused, mbedtls_x509_crt* crt, int depth, uint32_t* flags)
{
    (void)unused;
    (void)crt;
    (void)depth;
    *flags &= ~(MBEDTLS_X509_BADCERT_EXPIRED | MBEDTLS_X509_BADCERT_FUTURE);
    return 0;
}

/** Whether the last socket call failed only because it would have had to wait. */
bool would_block()
{
    return errno == EWOULDBLOCK || errno == EAGAIN;
}

/** Waits up to `wait_ms` for `fd` to become readable, or writable when `for_write`. */
bool wait_socket(int fd, bool for_write, uint32_t wait_ms)
{
    fd_set set;
    FD_ZERO(&set);
    FD_SET(fd, &set);
    struct timeval timeout;
    timeout.tv_sec = wait_ms / 1000;
    timeout.tv_usec = (wait_ms % 1000) * 1000;
    return lwip_select(fd + 1, for_write ? nullptr : &set, for_write ? &set : nullptr, nullptr, &timeout) > 0;
}

/** BIO send over the link's non-blocking socket. */
int bio_send(void* context, const unsigned char* buf, size_t len)
{
    note_tls_call();
    const TlsLink* const link = static_cast<const TlsLink*>(context);
    const int sent = lwip_send(link->fd, buf, len, MSG_DONTWAIT);
    if (sent >= 0)
        return sent;
    return would_block() ? MBEDTLS_ERR_SSL_WANT_WRITE : MBEDTLS_ERR_NET_SEND_FAILED;
}

/** BIO receive over the link's non-blocking socket. */
int bio_recv(void* context, unsigned char* buf, size_t len)
{
    note_tls_call();
    const TlsLink* const link = static_cast<const TlsLink*>(context);
    const int got = lwip_recv(link->fd, buf, len, MSG_DONTWAIT);
    if (got > 0)
        return got;
    if (got == 0)
        return MBEDTLS_ERR_NET_CONN_RESET;
    return would_block() ? MBEDTLS_ERR_SSL_WANT_READ : MBEDTLS_ERR_NET_RECV_FAILED;
}

/** Opens a non-blocking TCP connection to the broker's TLS port, waiting at most kConnectTimeoutMs; -1 on failure. */
int tcp_open()
{
    const int fd = lwip_socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (fd < 0)
        return -1;
    const int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0)
    {
        lwip_close(fd);
        return -1;
    }
    struct sockaddr_in peer;
    memset(&peer, 0, sizeof(peer));
    peer.sin_family = AF_INET;
    peer.sin_port = htons(kTlsPort);
    memcpy(&peer.sin_addr.s_addr, g_settings.broker_ip, 4);
    if (lwip_connect(fd, reinterpret_cast<struct sockaddr*>(&peer), sizeof(peer)) == 0)
        return fd;
    int error = errno;
    if (error == EINPROGRESS && wait_socket(fd, true, kConnectTimeoutMs))
    {
        socklen_t size = sizeof(error);
        if (lwip_getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size) == 0 && error == 0)
            return fd;
    }
    lwip_close(fd);
    return -1;
}

/** Closes a link: one non-blocking close_notify when asked, then frees the session and the socket. */
void close_tls(TlsLink& link, bool notify)
{
    if (notify && link.up)
    {
        note_tls_call();
        mbedtls_ssl_close_notify(&link.ssl);
    }
    mbedtls_ssl_free(&link.ssl);
    if (link.fd >= 0)
        lwip_close(link.fd);
    link.fd = -1;
    link.up = false;
}

/** Connects `link` and runs mbedtls_ssl_handshake to completion on this task, one handshake at a time. A null
 *  `hostname` turns off mbedTLS's own name check. The result's kind is left to the caller. */
Result open_tls(TlsLink& link, const mbedtls_ssl_config& conf, const char* hostname)
{
    Result result = {ResultKind::ConnectFailed, 0, Stage::None, 0, 0, 0, nullptr, nullptr};
    link.fd = tcp_open();
    if (link.fd < 0)
    {
        result.stage = Stage::Tcp;
        return result;
    }
    mbedtls_ssl_init(&link.ssl);
    int ret = mbedtls_ssl_setup(&link.ssl, &conf);
    if (ret == 0)
        ret = mbedtls_ssl_set_hostname(&link.ssl, hostname);
    if (ret != 0)
    {
        result.stage = Stage::Session;
        result.code = ret;
        close_tls(link, false);
        return result;
    }
    mbedtls_ssl_set_bio(&link.ssl, &link, bio_send, bio_recv, nullptr);

    const uint32_t started_us = micros();
    const uint32_t started_ms = millis();
    for (;;)
    {
        note_tls_call();
        ret = mbedtls_ssl_handshake(&link.ssl);
        if (ret != MBEDTLS_ERR_SSL_WANT_READ && ret != MBEDTLS_ERR_SSL_WANT_WRITE)
            break;
        const uint32_t elapsed_ms = millis() - started_ms;
        if (elapsed_ms >= kHandshakeTimeoutMs)
            break;
        const uint32_t left_ms = kHandshakeTimeoutMs - elapsed_ms;
        const uint32_t wait_ms = left_ms < kSocketWaitSliceMs ? left_ms : kSocketWaitSliceMs;
        wait_socket(link.fd, ret == MBEDTLS_ERR_SSL_WANT_WRITE, wait_ms);
    }
    result.handshake_us = micros() - started_us;
    result.verify_flags = mbedtls_ssl_get_verify_result(&link.ssl);
    result.code = ret;
    if (ret == 0)
    {
        link.up = true;
        result.version = mbedtls_ssl_get_version(&link.ssl);
        result.suite = mbedtls_ssl_get_ciphersuite(&link.ssl);
        return result;
    }
    const bool timed_out = ret == MBEDTLS_ERR_SSL_WANT_READ || ret == MBEDTLS_ERR_SSL_WANT_WRITE;
    result.stage = timed_out ? Stage::Timeout : Stage::Handshake;
    close_tls(link, false);
    return result;
}

/** Fills a client configuration shared by both verify policies: TLS 1.2 minimum, peer verification required
 *  against the compiled-in CA only, the worker's DRBG, X25519 offered ahead of P-256. */
int configure(mbedtls_ssl_config& conf, Worker& worker, int (*verify)(void*, mbedtls_x509_crt*, int, uint32_t*),
              void* verify_context)
{
    mbedtls_ssl_config_init(&conf);
    const int ret = mbedtls_ssl_config_defaults(&conf, MBEDTLS_SSL_IS_CLIENT, MBEDTLS_SSL_TRANSPORT_STREAM,
                                                MBEDTLS_SSL_PRESET_DEFAULT);
    if (ret != 0)
        return ret;
    mbedtls_ssl_conf_min_tls_version(&conf, MBEDTLS_SSL_VERSION_TLS1_2);
    mbedtls_ssl_conf_authmode(&conf, MBEDTLS_SSL_VERIFY_REQUIRED);
    mbedtls_ssl_conf_ca_chain(&conf, &worker.ca, nullptr);
    mbedtls_ssl_conf_rng(&conf, task_rng, &worker.rng);
    mbedtls_ssl_conf_groups(&conf, kGroups);
    mbedtls_ssl_conf_verify(&conf, verify, verify_context);
    return 0;
}

/** Sets up the worker's mbedTLS state on the worker task: its DRBG, the one trusted CA and both configurations. */
Result setup_worker(Worker& worker)
{
    Result result = {ResultKind::SetupFailed, 0, Stage::None, 0, 0, 0, nullptr, nullptr};
#if defined(MBEDTLS_PSA_CRYPTO_C)
    if (psa_crypto_init() != PSA_SUCCESS)
    {
        result.stage = Stage::Config;
        return result;
    }
#endif
    static const char kPersonalisation[] = "mqtt-tls-spike-worker";
    worker.rng.owner = xTaskGetCurrentTaskHandle();
    mbedtls_ctr_drbg_init(&worker.rng.drbg);
    int ret = mbedtls_ctr_drbg_seed(&worker.rng.drbg, hardware_entropy, nullptr,
                                    reinterpret_cast<const unsigned char*>(kPersonalisation),
                                    sizeof(kPersonalisation) - 1);
    if (ret != 0)
    {
        result.stage = Stage::Drbg;
        result.code = ret;
        return result;
    }
    mbedtls_x509_crt_init(&worker.ca);
    ret = mbedtls_x509_crt_parse(&worker.ca, reinterpret_cast<const unsigned char*>(g_settings.ca_pem),
                                 g_settings.ca_pem_size);
    if (ret != 0)
    {
        result.stage = Stage::CaParse;
        result.code = ret;
        return result;
    }
    if (worker.ca.next != nullptr)
    {
        result.stage = Stage::CaCount;
        return result;
    }
    ret = configure(worker.sec08_conf, worker, sec08_verify, &g_settings);
    if (ret == 0)
        ret = configure(worker.stock_conf, worker, stock_verify, nullptr);
    if (ret != 0)
    {
        result.stage = Stage::Config;
        result.code = ret;
        return result;
    }
    for (TlsLink& link : worker.links)
        link.fd = -1;
    worker.probe.fd = -1;
    result.kind = ResultKind::Ready;
    return result;
}

/** Runs one job on the worker task. */
Result run_job(Worker& worker, const Job& job)
{
    if (job.kind == JobKind::Probe)
    {
        Result result = open_tls(worker.probe, worker.stock_conf, g_settings.broker_ip_text);
        close_tls(worker.probe, true);
        result.kind = ResultKind::Probed;
        return result;
    }
    TlsLink& link = worker.links[job.link];
    if (job.kind == JobKind::Disconnect)
    {
        close_tls(link, true);
        return {ResultKind::Disconnected, job.link, Stage::None, 0, 0, 0, nullptr, nullptr};
    }
    if (link.up)
        close_tls(link, true);
    Result result = open_tls(link, worker.sec08_conf, nullptr);
    result.kind = result.code == 0 && result.stage == Stage::None ? ResultKind::Connected : ResultKind::ConnectFailed;
    result.link = job.link;
    return result;
}

/** Hands a result back to the loop task, waiting a tick while every result slot is taken. */
void post_result(const Result& result)
{
    while (!g_results.push(result))
        vTaskDelay(1);
}

/** The worker task: sets up mbedTLS, then takes jobs from the job slots, one at a time, and posts each result. */
void worker_main(void* unused)
{
    (void)unused;
    const Result ready = setup_worker(g_worker);
    post_result(ready);
    if (ready.kind != ResultKind::Ready)
    {
        for (;;)
            vTaskDelay(portMAX_DELAY);
    }
    for (;;)
    {
        Job job;
        while (g_jobs.pop(job))
            post_result(run_job(g_worker, job));
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(10));
    }
}

/** Creates the worker task on core 0 at kWorkerPriority; false when FreeRTOS could not create it. */
bool start_worker()
{
    return xTaskCreatePinnedToCore(worker_main, "tls_worker", kWorkerStackBytes, nullptr, kWorkerPriority,
                                   &g_worker_task, kWorkerCore) == pdPASS;
}

/** Hands a job to the worker through the job slots and wakes it; false when every job slot is taken. */
bool post_job(JobKind kind, uint8_t link)
{
    if (!g_jobs.push({kind, link}))
        return false;
    xTaskNotifyGive(g_worker_task);
    return true;
}

}

#endif
