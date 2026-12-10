// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
bm_tls_worker.h - the TLS handshake worker

One FreeRTOS task pinned to core 0 runs one handshake job at a time while the
PLC loop runs on core 1. The loop hands a job over with start() and takes the
outcome with poll(); from start() until poll() reports done or failed, the
job's TLS context and connection belong to the worker. Jobs and outcomes cross
in single-producer single-consumer slots, so neither side waits for the other.
Each task draws randomness from its own CTR-DRBG, seeded from esp_fill_random().
On a host build (HOST), BM_TLS_WORKER_HOST_INLINE runs the job inside poll()
and BM_TLS_WORKER_HOST_PTHREAD runs it on a pthread.
*/

#ifndef BM_TLS_WORKER_H
#define BM_TLS_WORKER_H

#include "bm_tls.h"

#if BM_TLS_ENABLED

#include <stddef.h>
#include <stdint.h>

#include "openplc_mqtt.h"

namespace bm_tls_worker {

/** Outcome of one step of a job. */
enum StepResult : uint8_t
{
    /** The job waits for the network: step again later. */
    STEP_AGAIN,
    STEP_DONE,
    /** The job ended; the step set its code. */
    STEP_FAILED
};

/** One handshake job: `step(context, code)` runs on the worker until it returns STEP_DONE or STEP_FAILED. */
struct Job
{
    StepResult (*step)(void* context, openplc_mqtt_err* code);
    void* context;
};

/** State of the job handed over by start(), as poll() reports it. */
enum JobState : uint8_t
{
    JOB_PENDING,
    JOB_DONE,
    JOB_FAILED
};

/** Whether the worker runs, starting it on the first call; false when it could not be started. Loop only. */
bool ready();

/** Hands `job` to the worker; false while another job is pending or the worker does not run. Loop only. */
bool start(const Job& job);

/**
 * The state of the job last started. JOB_DONE and JOB_FAILED (with `*code`) hand the job's context back to the loop
 * and free the worker for the next job. Loop only.
 */
JobState poll(openplc_mqtt_err* code);

/** Marks the pending job cancelled: it ends JOB_FAILED at its next step. Never waits. Loop only. */
void cancel();

/** mbedTLS random callback drawing from the CTR-DRBG `context`, one of worker_rng() and loop_rng(). */
int task_random(void* context, unsigned char* out, size_t len);

/** The worker's CTR-DRBG, for a context the worker owns; seeded by the worker before its first job. */
void* worker_rng();

/** The loop's CTR-DRBG, for a context the loop owns; seeded on the first call, so only the loop calls it. */
void* loop_rng();

/** Jobs that ended JOB_DONE since the start or the last reset_counts(). */
uint32_t completed();

/** Most jobs pending at once since the start or the last reset_counts(). */
uint32_t max_pending();

/** Starts the two counts over. */
void reset_counts();

}

#endif

#endif
