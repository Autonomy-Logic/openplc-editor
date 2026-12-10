// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
modbus_debug.h - OpenPLC always-on debugger function codes (0x41-0x4E)

The debugger PDU handlers, dispatched from process_mbpacket. Kept ungated: the
dispatch in modbus_pdu references them unconditionally (the always-on debugger is
present on every baremetal build). This is the growth home for future custom FCs.
*/

#ifndef MODBUS_DEBUG_H
#define MODBUS_DEBUG_H

#include "modbus_frame.h"

// Phase 4 debugger entrypoints. Signatures changed from MatIEC-era
// (flat u16 index) to the (array_idx: u8, elem_idx: u16) addressing model.
void debugInfo(void);
void debugSetTrace(uint8_t arr, uint16_t elem, uint8_t flag,
                   uint16_t len, void *value);
void debugGetTrace(uint8_t arr, uint16_t startidx, uint16_t endidx);
void debugGetTraceList(uint16_t numIndexes, uint8_t *indexArray);
void debugGetMd5(void *endianness);
// Always-on debugger extras — served even without full Modbus (DEBUGGER_ENABLED).
void debugGetStatus(void);
void debugGetVersion(void);
void debugGetDeviceId(void);
// On-device license storage (0x49/0x4A). `len` is the BIG-ENDIAN wire length
// (already unpacked by the dispatcher); the blob CONTENT is little-endian.
void debugWriteLicense(uint16_t len, const uint8_t *blob);  // 0x49
void debugReadLicense(void);                                // 0x4A
// FC 0x4B -- set the runtime run/stop state. Command only; the state is read
// back through debugGetStatus (FC 0x46), which reports it.
void plcSetState(uint8_t desired);
// FC 0x4C -- reboot into the device's firmware bootloader (magic-guarded, so a
// stray frame can't reset a running PLC). `magic` points at the 4 payload bytes.
void rebootToBootloader(const uint8_t *magic);
// FC 0x4D -- report the device's programming-lock state. Read-only and
// side-effect free (unlike 0x4C, which raises the unlock prompt on the device),
// so the editor can poll it while waiting for the user to unlock.
void getLockState(void);
// FC 0x4E -- store a generated board ID once. `id` points at the 16 payload bytes; the frame carries a CRC on RTU.
void debugProvisionBoardId(const uint8_t *id);
#ifdef HMI_TEST_READOUT
// FC 0x4F / 0x50 -- test-only HMI readout, compiled in by `openplc-cli compile
// --hmi-test-readout`: the current display list in chunks, and the HMI task's counters.
void hmiGetDisplayList(uint32_t offset, uint8_t max_len);
void hmiGetStats(void);
#endif
#ifdef LOOP_TEST_READOUT
// FC 0x51 -- test-only loop readout, compiled in by `openplc-cli compile --loop-test-readout`: scan timing and TLS
// handshake counts. Bit 0 of `flags` starts the counts over after the read.
void loopGetStats(uint8_t flags);
#endif

#endif
