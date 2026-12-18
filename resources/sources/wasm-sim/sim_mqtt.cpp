// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * The MQTT client in the simulator: every operation of openplc_mqtt.h answers
 * OPENPLC_MQTT_ERR_NOT_AVAILABLE_IN_SIMULATOR while the client is enabled. The
 * simulator runs program logic only, so nothing here opens a socket or
 * resolves a name.
 */
#include "openplc_mqtt.h"

/** Reports not available while enabled, and a clean idle state when disabled; takes no slot. */
openplc_mqtt_err openplc_mqtt_client_poll(uint8_t *slot, const openplc_mqtt_client_config *cfg, bool enable,
                                          openplc_mqtt_client_status *status_out)
{
    (void)slot;
    (void)cfg;
    openplc_mqtt_err code = enable ? OPENPLC_MQTT_ERR_NOT_AVAILABLE_IN_SIMULATOR : OPENPLC_MQTT_ERR_OK;
    if (status_out != NULL) {
        status_out->connected = false;
        status_out->busy = false;
        status_out->error = enable;
        status_out->error_code = code;
    }
    return code;
}

openplc_mqtt_err openplc_mqtt_publish_start(uint8_t slot, const char *topic, size_t topic_len, const uint8_t *payload,
                                            size_t payload_len, uint8_t qos, bool retain, uint16_t *job_out)
{
    (void)slot;
    (void)topic;
    (void)topic_len;
    (void)payload;
    (void)payload_len;
    (void)qos;
    (void)retain;
    (void)job_out;
    return OPENPLC_MQTT_ERR_NOT_AVAILABLE_IN_SIMULATOR;
}

openplc_mqtt_err openplc_mqtt_subscribe_start(uint8_t slot, const char *filter, size_t filter_len, uint8_t qos,
                                              uint8_t *sub_out)
{
    (void)slot;
    (void)filter;
    (void)filter_len;
    (void)qos;
    (void)sub_out;
    return OPENPLC_MQTT_ERR_NOT_AVAILABLE_IN_SIMULATOR;
}

openplc_mqtt_err openplc_mqtt_unsubscribe_start(uint8_t slot, const char *filter, size_t filter_len,
                                                uint16_t *job_out)
{
    (void)slot;
    (void)filter;
    (void)filter_len;
    (void)job_out;
    return OPENPLC_MQTT_ERR_NOT_AVAILABLE_IN_SIMULATOR;
}

openplc_mqtt_err openplc_mqtt_job_poll(uint8_t slot, uint16_t job, openplc_mqtt_job_status *status_out)
{
    (void)slot;
    (void)job;
    if (status_out != NULL) {
        status_out->busy = false;
        status_out->done = false;
        status_out->error = true;
        status_out->error_code = OPENPLC_MQTT_ERR_NOT_AVAILABLE_IN_SIMULATOR;
    }
    return OPENPLC_MQTT_ERR_NOT_AVAILABLE_IN_SIMULATOR;
}

openplc_mqtt_err openplc_mqtt_subscription_poll(uint8_t slot, uint8_t sub, openplc_mqtt_subscription_status *status_out)
{
    (void)slot;
    (void)sub;
    if (status_out != NULL) {
        status_out->subscribed = false;
        status_out->lost_count = 0;
        status_out->last_error_code = OPENPLC_MQTT_ERR_NOT_AVAILABLE_IN_SIMULATOR;
    }
    return OPENPLC_MQTT_ERR_NOT_AVAILABLE_IN_SIMULATOR;
}

/** Never has a message: the simulator receives nothing. */
int openplc_mqtt_receive_pop(uint8_t slot, uint8_t sub, char *topic, size_t topic_cap, size_t *topic_len_out,
                             uint8_t *payload, size_t payload_cap, size_t *payload_len_out)
{
    (void)slot;
    (void)sub;
    (void)topic;
    (void)topic_cap;
    (void)payload;
    (void)payload_cap;
    if (topic_len_out != NULL) *topic_len_out = 0;
    if (payload_len_out != NULL) *payload_len_out = 0;
    return 0;
}
