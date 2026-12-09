// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
demo_main.cpp - the computer build of project "mqtt-demo" for the broker run:
the program the real pipeline generated, the runtime glue and the bare-metal
MQTT client over POSIX sockets, driven as Baremetal.ino's loop drives them, one
pass every 20 ms of real time, for the number of seconds given (30 by default).
run.mjs checks that a subscriber to "plant/tick" on the local Mosquitto
receives the program's message.
*/

#include <stdio.h>
#include <stdlib.h>

#include "Arduino.h"
#include "arduino_runtime_glue.h"
#include "baremetal_net.h"
#include "mqtt_client.h"
#include "openplc.h"

IEC_BOOL *bool_input[MAX_DIGITAL_INPUT / 8][8] = {};
IEC_BOOL *bool_output[MAX_DIGITAL_OUTPUT / 8][8] = {};
IEC_UINT *int_input[MAX_ANALOG_INPUT] = {};
IEC_UINT *int_output[MAX_ANALOG_OUTPUT] = {};
IEC_REAL *real_input[MAX_REAL_INPUT] = {};
IEC_REAL *real_output[MAX_REAL_OUTPUT] = {};
IEC_UINT *int_memory[MAX_MEMORY_WORD] = {};
IEC_UDINT *dint_memory[MAX_MEMORY_DWORD] = {};
IEC_ULINT *lint_memory[MAX_MEMORY_LWORD] = {};

const unsigned long SCAN_MS = 20;

/** The computer has no inputs: the board HAL's input read, empty. */
void updateInputBuffers()
{
}

/** The computer has no outputs: the board HAL's output write, empty. */
void updateOutputBuffers()
{
}

/** Runs the program and the MQTT client for argv[1] seconds; returns 0. */
int harness_main(int argc, char **argv)
{
    const unsigned long seconds = argc > 1 ? strtoul(argv[1], NULL, 10) : 30;
    runtime_bind_located_vars();
    runtime_discover_tasks();
    runtime_init_plc_state();
    const unsigned long until = millis() + seconds * 1000ul;
    while ((long)(until - millis()) > 0)
    {
        const unsigned long start = millis();
        bm_net::pass_begin();
        if (runtime_get_plc_state() == PLC_STATE_RUNNING)
            runtime_plc_cycle();
        const unsigned long spent = millis() - start;
        const unsigned long slack_ms = spent < SCAN_MS ? SCAN_MS - spent : 0;
        mqtt_task(slack_ms * 1000ul);
        const unsigned long used = millis() - start;
        if (used < SCAN_MS)
            delay(SCAN_MS - used);
    }
    printf("demo ran %lu s\n", seconds);
    return 0;
}
