// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®

#include "bm_tls_worker.h"

#if BM_TLS_ENABLED

#if defined(HOST)
#if defined(BM_TLS_WORKER_HOST_INLINE) && defined(BM_TLS_WORKER_HOST_PTHREAD)
#error "bm_tls_worker: a host build defines both BM_TLS_WORKER_HOST_INLINE and BM_TLS_WORKER_HOST_PTHREAD"
#elif !defined(BM_TLS_WORKER_HOST_INLINE) && !defined(BM_TLS_WORKER_HOST_PTHREAD)
#error "bm_tls_worker: a host build defines neither BM_TLS_WORKER_HOST_INLINE nor BM_TLS_WORKER_HOST_PTHREAD"
#endif
#endif

#include <atomic>

#include <esp_random.h>
#include <mbedtls/ctr_drbg.h>

#if !defined(HOST)
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#elif defined(BM_TLS_WORKER_HOST_PTHREAD)
#include <pthread.h>
#include <time.h>
#endif

namespace bm_tls_worker {

namespace {

/** Ring of N slots for exactly one producer and one consumer, lock-free: push() only from the producer, pop() only
 *  from the consumer. N is a power of two so the free-running indexes wrap cleanly. */
template <typename T, size_t N>
class SpscSlots
{
    static_assert(N > 0 && (N & (N - 1)) == 0, "SpscSlots needs a power-of-two slot count");

public:
    /** Copies `item` into a free slot; false when every slot is taken. Producer only. */
    bool push(const T& item)
    {
        const uint32_t head = head_.load(std::memory_order_relaxed);
        const uint32_t tail = tail_.load(std::memory_order_acquire);
        if (head - tail >= N)
            return false;
        items_[head % N] = item;
        head_.store(head + 1, std::memory_order_release);
        return true;
    }

    /** Moves the oldest item into `item`; false when the ring is empty. Consumer only. */
    bool pop(T& item)
    {
        const uint32_t tail = tail_.load(std::memory_order_relaxed);
        const uint32_t head = head_.load(std::memory_order_acquire);
        if (head == tail)
            return false;
        item = items_[tail % N];
        tail_.store(tail + 1, std::memory_order_release);
        return true;
    }

private:
    T items_[N];
    std::atomic<uint32_t> head_{0};
    std::atomic<uint32_t> tail_{0};
};

/** How a job ended. */
struct Outcome
{
    JobState state;
    openplc_mqtt_err code;
};

/** A CTR-DRBG owned by one task. */
struct TaskRng
{
    mbedtls_ctr_drbg_context drbg;
    bool seeded;
};

/** Jobs handed from the loop to the worker. */
SpscSlots<Job, 1> g_jobs;

/** Outcomes handed from the worker back to the loop. */
SpscSlots<Outcome, 1> g_outcomes;

/** Set by cancel(), cleared by start(); the worker reads it before each step. */
std::atomic<bool> g_cancel(false);

/** A job was started and poll() has not reported its end. Loop only. */
bool g_pending = false;

/** The worker runs. Loop only. */
bool g_running = false;

/** Jobs that ended JOB_DONE. Loop only. */
uint32_t g_completed = 0;

/** Most jobs pending at once. Loop only. */
uint32_t g_max_pending = 0;

TaskRng g_worker_rng;
TaskRng g_loop_rng;

/** CTR-DRBG entropy source: the ESP32 hardware random number generator. */
int hardware_entropy(void* unused, unsigned char* out, size_t len)
{
    (void)unused;
    esp_fill_random(out, len);
    return 0;
}

/** Seeds `rng` from the hardware generator unless it already is; false when seeding failed. */
bool seed(TaskRng& rng, const char* personal, size_t personal_len)
{
    if (rng.seeded)
        return true;
    mbedtls_ctr_drbg_init(&rng.drbg);
    if (mbedtls_ctr_drbg_seed(&rng.drbg, hardware_entropy, NULL, (const unsigned char*)personal, personal_len) != 0)
    {
        mbedtls_ctr_drbg_free(&rng.drbg);
        return false;
    }
    rng.seeded = true;
    return true;
}

/** Runs one step of `job` on the worker; true when the job ended, its outcome in `out`. */
bool step_job(const Job& job, Outcome& out)
{
    static const char PERSONAL[] = "openplc mqtt tls worker";
    out.state = JOB_FAILED;
    out.code = OPENPLC_MQTT_ERR_TLS_HANDSHAKE_FAILED;
    if (g_cancel.load(std::memory_order_acquire))
        return true;
    if (!seed(g_worker_rng, PERSONAL, sizeof PERSONAL - 1))
        return true;
    openplc_mqtt_err code = OPENPLC_MQTT_ERR_TLS_HANDSHAKE_FAILED;
    switch (job.step(job.context, &code))
    {
        case STEP_AGAIN:
            return false;
        case STEP_DONE:
            out.state = JOB_DONE;
            out.code = OPENPLC_MQTT_ERR_OK;
            return true;
        default:
            out.code = code;
            return true;
    }
}

#if !defined(HOST)

/** Stack of the worker task, in bytes. */
const uint32_t WORKER_STACK_BYTES = 8192;

/** Priority of the worker task: under lwIP's and the Wi-Fi driver's tasks. */
const UBaseType_t WORKER_PRIORITY = 2;

/** Core of the worker task; the loop task runs on the other one. */
const BaseType_t WORKER_CORE = 0;

TaskHandle_t g_task = NULL;

/** The worker task: takes each job as it comes and steps it, waiting one tick between steps, until it ends. */
void worker_main(void* unused)
{
    (void)unused;
    for (;;)
    {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        Job job;
        while (g_jobs.pop(job))
        {
            Outcome out;
            while (!step_job(job, out))
                ulTaskNotifyTake(pdTRUE, 1);
            while (!g_outcomes.push(out))
                vTaskDelay(1);
        }
    }
}

/** Creates the worker task; false when FreeRTOS could not. */
bool launch()
{
    return xTaskCreatePinnedToCore(worker_main, "mqtt_tls", WORKER_STACK_BYTES, NULL, WORKER_PRIORITY, &g_task,
                                   WORKER_CORE) == pdPASS;
}

/** Wakes the worker for a new job or a cancel. */
void wake()
{
    xTaskNotifyGive(g_task);
}

#elif defined(BM_TLS_WORKER_HOST_PTHREAD)

/** Real time the host worker sleeps between polls of its job slot and between steps: 100 µs. */
const struct timespec HOST_WAIT = {0, 100000};

/** Sleeps HOST_WAIT of real time. */
void host_wait()
{
    nanosleep(&HOST_WAIT, NULL);
}

/** The host worker thread: takes each job as it comes and steps it until it ends. */
void* worker_main(void* unused)
{
    (void)unused;
    for (;;)
    {
        Job job;
        if (!g_jobs.pop(job))
        {
            host_wait();
            continue;
        }
        Outcome out;
        while (!step_job(job, out))
            host_wait();
        while (!g_outcomes.push(out))
            host_wait();
    }
    return NULL;
}

/** Starts the worker thread; false when it could not be created. */
bool launch()
{
    pthread_t thread;
    if (pthread_create(&thread, NULL, worker_main, NULL) != 0)
        return false;
    pthread_detach(thread);
    return true;
}

/** The host worker thread polls its job slot, so nothing wakes it. */
void wake() {}

#else

/** The job poll() steps. */
Job g_inline_job;

bool launch()
{
    return true;
}

#endif

}

bool ready()
{
    if (!g_running)
        g_running = launch();
    return g_running;
}

bool start(const Job& job)
{
    if (g_pending || !ready())
        return false;
    g_cancel.store(false, std::memory_order_release);
#if defined(BM_TLS_WORKER_HOST_INLINE)
    g_inline_job = job;
#else
    if (!g_jobs.push(job))
        return false;
    wake();
#endif
    g_pending = true;
    if (g_max_pending < 1u)
        g_max_pending = 1u;
    return true;
}

JobState poll(openplc_mqtt_err* code)
{
    *code = OPENPLC_MQTT_ERR_TLS_HANDSHAKE_FAILED;
    if (!g_pending)
        return JOB_FAILED;
    Outcome out;
#if defined(BM_TLS_WORKER_HOST_INLINE)
    if (!step_job(g_inline_job, out))
        return JOB_PENDING;
#else
    if (!g_outcomes.pop(out))
        return JOB_PENDING;
#endif
    g_pending = false;
    if (out.state == JOB_DONE)
        g_completed++;
    *code = out.code;
    return out.state;
}

void cancel()
{
    if (!g_pending)
        return;
    g_cancel.store(true, std::memory_order_release);
#if !defined(BM_TLS_WORKER_HOST_INLINE)
    wake();
#endif
}

int task_random(void* context, unsigned char* out, size_t len)
{
    TaskRng* const rng = static_cast<TaskRng*>(context);
    if (!rng->seeded)
        return MBEDTLS_ERR_CTR_DRBG_ENTROPY_SOURCE_FAILED;
    return mbedtls_ctr_drbg_random(&rng->drbg, out, len);
}

void* worker_rng()
{
    return &g_worker_rng;
}

void* loop_rng()
{
    static const char PERSONAL[] = "openplc mqtt tls loop";
    seed(g_loop_rng, PERSONAL, sizeof PERSONAL - 1);
    return &g_loop_rng;
}

uint32_t completed()
{
    return g_completed;
}

uint32_t max_pending()
{
    return g_max_pending;
}

void reset_counts()
{
    g_completed = 0;
    g_max_pending = g_pending ? 1u : 0u;
}

}

#endif
