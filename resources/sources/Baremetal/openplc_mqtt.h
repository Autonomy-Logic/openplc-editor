// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®

#ifndef OPENPLC_MQTT_H
#define OPENPLC_MQTT_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/** Version of the MQTT client API this header declares. */
#define OPENPLC_MQTT_API_VERSION 1

/**
 * MQTT client error codes. Values are fixed and appended only, never renumbered,
 * and match `MQTT_ERROR_CODES` in the editor's `error-codes.ts`. CONNACK 4 and 5
 * map to OPENPLC_MQTT_ERR_AUTH_REFUSED.
 */
typedef enum openplc_mqtt_err {
    OPENPLC_MQTT_ERR_OK = 0,
    OPENPLC_MQTT_ERR_NAME_RESOLUTION = 1,
    OPENPLC_MQTT_ERR_BROKER_UNREACHABLE = 2,
    OPENPLC_MQTT_ERR_AUTH_REFUSED = 3,
    OPENPLC_MQTT_ERR_CERT_INVALID = 4,
    OPENPLC_MQTT_ERR_CERT_NAME_UNKNOWN = 5,
    OPENPLC_MQTT_ERR_CLIENT_KEY_MISMATCH = 6,
    OPENPLC_MQTT_ERR_CLIENT_CERT_REQUIRES_TLS = 7,
    OPENPLC_MQTT_ERR_TLS_HANDSHAKE_FAILED = 8,
    OPENPLC_MQTT_ERR_HOST_NAME_NOT_SUPPORTED = 9,
    OPENPLC_MQTT_ERR_NOT_CONNECTED = 10,
    OPENPLC_MQTT_ERR_TOO_LONG = 11,
    OPENPLC_MQTT_ERR_QUEUE_OVERFLOW = 12,
    OPENPLC_MQTT_ERR_LIMIT_REACHED = 13,
    OPENPLC_MQTT_ERR_SUBSCRIPTION_REFUSED = 14,
    OPENPLC_MQTT_ERR_ACK_TIMEOUT = 15,
    OPENPLC_MQTT_ERR_PROTOCOL_VIOLATION = 16,
    OPENPLC_MQTT_ERR_NOT_SUPPORTED_ON_TARGET = 17,
    OPENPLC_MQTT_ERR_NOT_AVAILABLE_IN_SIMULATOR = 18,
    OPENPLC_MQTT_ERR_CONNECTION_LOST = 19,
    OPENPLC_MQTT_ERR_CONNECT_REFUSED = 20,
    OPENPLC_MQTT_ERR_INVALID_INPUT = 21
} openplc_mqtt_err;

/**
 * Connection settings handed to openplc_mqtt_client_poll(). Every string is a
 * pointer plus its length in bytes, with no terminator assumed; a NULL pointer
 * or a zero length means the field is not set. Snapshotted on the rising edge of
 * `enable`, so the caller's buffers need not outlive the call.
 */
typedef struct openplc_mqtt_client_config {
    const char *broker;
    size_t broker_len;
    uint16_t port;
    const char *client_id;
    size_t client_id_len;
    const char *username;
    size_t username_len;
    const char *password;
    size_t password_len;
    bool tls;
    const char *ca_cert_name;
    size_t ca_cert_name_len;
    const char *client_cert_name;
    size_t client_cert_name_len;
    const char *client_key;
    size_t client_key_len;
    uint32_t keep_alive_ms;
    uint32_t connect_timeout_ms;
    const char *will_topic;
    size_t will_topic_len;
    const uint8_t *will_payload;
    size_t will_payload_len;
    uint8_t will_qos;
    bool will_retain;
} openplc_mqtt_client_config;

/**
 * State of one client connection, as openplc_mqtt_client_poll() reports it.
 * `busy` is true while connecting or retrying, and also for a call that finds
 * the slot held by a runtime that serves connections from another thread; such
 * a call keeps `connected` as it was.
 */
typedef struct openplc_mqtt_client_status {
    bool connected;
    bool busy;
    bool error;
    openplc_mqtt_err error_code;
} openplc_mqtt_client_status;

/** State of one publish or unsubscribe job, as openplc_mqtt_job_poll() reports it. */
typedef struct openplc_mqtt_job_status {
    bool busy;
    bool done;
    bool error;
    openplc_mqtt_err error_code;
} openplc_mqtt_job_status;

/** State of one subscription, as openplc_mqtt_subscription_poll() reports it. */
typedef struct openplc_mqtt_subscription_status {
    bool subscribed;
    uint32_t lost_count;
    openplc_mqtt_err last_error_code;
} openplc_mqtt_subscription_status;

/** One certificate or key the project embeds: its name and its PEM text, `pem_len` bytes with no terminator assumed. */
typedef struct openplc_project_cert {
    const char *name;
    size_t name_len;
    const char *pem;
    size_t pem_len;
} openplc_project_cert;

/** The project's certificate table; read only the first openplc_project_certs_count entries. Weak empty default: openplc_mqtt_certs_weak.cpp on bare metal, mqtt_bridge.c on Runtime v4. */
extern const openplc_project_cert openplc_project_certs[];

/** Number of entries in openplc_project_certs; 0 by the weak default. */
extern const size_t openplc_project_certs_count;

/**
 * Drives one client connection; called by MQTT_CLIENT on every scan and returns
 * at once. On the rising edge of `enable` it takes a slot into `*slot` (0 means
 * none) and snapshots `cfg`; while enabled it fills `status_out`; on the falling
 * edge it closes the connection and releases the slot.
 *
 * @param slot In and out: the caller's slot, 0 before the first connect.
 * @param cfg Connection settings, read on the rising edge only; a password
 *        without a user name ends with INVALID_INPUT.
 * @param enable Level of the block's enable input.
 * @param status_out Receives connected, busy, error and the error code.
 * @return OPENPLC_MQTT_ERR_OK, or the code also written to `status_out`;
 *         OPENPLC_MQTT_ERR_LIMIT_REACHED when every slot is taken.
 */
openplc_mqtt_err openplc_mqtt_client_poll(uint8_t *slot, const openplc_mqtt_client_config *cfg, bool enable,
                                          openplc_mqtt_client_status *status_out);

/**
 * Starts one publish job on the rising edge of MQTT_PUBLISH's request and
 * returns at once. The topic and payload are copied before it returns.
 *
 * @param slot Connection slot from openplc_mqtt_client_poll(); 0 (no
 *        connection) answers NOT_CONNECTED once the other inputs pass.
 * @param topic Topic name, `topic_len` bytes; wildcards are refused.
 * @param payload Message body, `payload_len` bytes.
 * @param qos 0 or 1.
 * @param retain Broker retains the message.
 * @param job_out Receives the job handle on success.
 * @return OPENPLC_MQTT_ERR_OK, NOT_CONNECTED, TOO_LONG or INVALID_INPUT;
 *         LIMIT_REACHED when the connection has no free job.
 */
openplc_mqtt_err openplc_mqtt_publish_start(uint8_t slot, const char *topic, size_t topic_len, const uint8_t *payload,
                                            size_t payload_len, uint8_t qos, bool retain, uint16_t *job_out);

/**
 * Starts a subscription with its own receive queue on the rising edge of
 * MQTT_SUBSCRIBE's request and returns at once.
 *
 * @param slot Connection slot from openplc_mqtt_client_poll(); 0 (no
 *        connection) answers NOT_CONNECTED once the other inputs pass.
 * @param filter Topic filter, `filter_len` bytes.
 * @param qos Highest QoS requested, 0 or 1.
 * @param sub_out Receives the subscription handle on success.
 * @return OPENPLC_MQTT_ERR_OK, TOO_LONG, LIMIT_REACHED, NOT_CONNECTED or
 *         INVALID_INPUT, checked in this order: INVALID_INPUT for a NULL
 *         output, a slot above the connection maximum or a QoS above 1;
 *         TOO_LONG for `filter_len` over the target's text limit;
 *         INVALID_INPUT for an empty or malformed filter; NOT_CONNECTED;
 *         LIMIT_REACHED.
 */
openplc_mqtt_err openplc_mqtt_subscribe_start(uint8_t slot, const char *filter, size_t filter_len, uint8_t qos,
                                              uint8_t *sub_out);

/**
 * Starts one unsubscribe job on the rising edge of MQTT_UNSUBSCRIBE's request
 * and returns at once.
 *
 * @param slot Connection slot from openplc_mqtt_client_poll(); 0 (no
 *        connection) answers NOT_CONNECTED once the other inputs pass.
 * @param filter Topic filter to drop, `filter_len` bytes.
 * @param job_out Receives the job handle on success.
 * @return OPENPLC_MQTT_ERR_OK, TOO_LONG, NOT_CONNECTED or INVALID_INPUT;
 *         LIMIT_REACHED when the connection has no free job. Checked in this
 *         order: INVALID_INPUT for a NULL output or a slot above the
 *         connection maximum; TOO_LONG for `filter_len` over the target's
 *         text limit; INVALID_INPUT for an empty or malformed filter;
 *         NOT_CONNECTED; LIMIT_REACHED.
 */
openplc_mqtt_err openplc_mqtt_unsubscribe_start(uint8_t slot, const char *filter, size_t filter_len,
                                                uint16_t *job_out);

/**
 * Reports a publish or unsubscribe job: busy, done, or error with its code.
 *
 * @param slot Connection slot the job was started on.
 * @param job Handle from openplc_mqtt_publish_start() or openplc_mqtt_unsubscribe_start().
 * @param status_out Receives the job state.
 * @return OPENPLC_MQTT_ERR_OK, or the job's error code.
 */
openplc_mqtt_err openplc_mqtt_job_poll(uint8_t slot, uint16_t job, openplc_mqtt_job_status *status_out);

/**
 * Reports a subscription: subscribed flag, messages lost to a full queue, and
 * the last error code.
 *
 * @param slot Connection slot the subscription was started on.
 * @param sub Handle from openplc_mqtt_subscribe_start().
 * @param status_out Receives the subscription state.
 * @return OPENPLC_MQTT_ERR_OK, or the subscription's last error code.
 *         TOO_LONG, for a received topic or payload refused since the last
 *         poll, is returned once; that poll resets the code to OK.
 *         QUEUE_OVERFLOW does not replace a pending TOO_LONG.
 */
openplc_mqtt_err openplc_mqtt_subscription_poll(uint8_t slot, uint8_t sub,
                                                openplc_mqtt_subscription_status *status_out);

/**
 * Pops the oldest queued message of a subscription into the caller's buffers.
 * Never writes past `topic_cap` or `payload_cap` and writes no terminator; a
 * message that does not fit is dropped and reported as TOO_LONG.
 *
 * @param slot Connection slot the subscription was started on.
 * @param sub Handle from openplc_mqtt_subscribe_start().
 * @param topic Receives the topic, at most `topic_cap` bytes.
 * @param topic_len_out Receives the topic length in bytes.
 * @param payload Receives the payload, at most `payload_cap` bytes.
 * @param payload_len_out Receives the payload length in bytes.
 * @return 1 when a message was popped, 0 when no message is available on this call (the queue is empty, or the service is busy with the slot; the message stays queued for a later call), or the
 *         negated openplc_mqtt_err code on an error.
 */
int openplc_mqtt_receive_pop(uint8_t slot, uint8_t sub, char *topic, size_t topic_cap, size_t *topic_len_out,
                             uint8_t *payload, size_t payload_cap, size_t *payload_len_out);

#ifdef __cplusplus
}
#endif

#endif
