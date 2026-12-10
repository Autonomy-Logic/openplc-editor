// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
modbus_types.h - Shared type/constant declarations for the OpenPLC Modbus slave

Pure declarations only (enums, MBinfo, frame-size constants, status codes,
bit helpers). No storage, no functions — every Modbus TU includes this so the
protocol, transport, register and debug layers agree on the same contracts.
*/

#ifndef MODBUS_TYPES_H
#define MODBUS_TYPES_H

// Brings <Arduino.h>, the generated defines.h and the composite build gates
// (MB_SERIAL_ACTIVE, DEBUG_* defaults). Every modbus_* TU reaches defines.h
// through this single path — defines.h itself has no include guard.
#include "modbus_config.h"

#ifndef bitRead
    #define bitRead(value, bit) (((value) >> (bit)) & 0x01)
#endif
//#define bitSet(value, bit) ((value) |= (1UL << (bit)))
//#define bitClear(value, bit) ((value) &= ~(1UL << (bit)))
#ifndef bitWrite
    #define bitWrite(value, bit, bitvalue) (bitvalue ? bitSet(value, bit) : bitClear(value, bit))
#endif

#define COILS           0
#define INPUTSTATUS     1

// Widest single value the debug READ path can put on the wire. The numbers live
// on the C-ABI surface (arduino_runtime_glue.h), which is where strucpp's
// constants are mirrored for callers that cannot include its C++17 headers, and
// a static_assert there holds them to the real ones.
#include "arduino_runtime_glue.h"
// Bytes the DEBUG_GET response spends before its first value.
#define MB_DEBUG_GET_HEADER    11

// The frame has to hold that header plus the widest value the target can
// produce, or that value can never be read at all -- it is skipped in silence,
// and the read returns nothing.
//
// The small AVRs keep the 128 they have always had. An `IECWStringVar<254>` is
// ~1020 bytes of SRAM on its own, more than an ATmega168 has in total, so a
// WSTRING cannot be declared on those parts and there is nothing here to fix.
#if defined(__AVR_ATmega328P__) || defined(__AVR_ATmega168__) || defined(__AVR_ATmega32U4__) || defined(__AVR_ATmega16U4__)
    #define MAX_MB_FRAME 128
#else
    #define MAX_MB_FRAME (MB_DEBUG_GET_HEADER + OPENPLC_DEBUG_WSTRING_WIRE + 8)  /* 272 */
#endif

// Responses must leave room for the RTU CRC, or the serial path replaces them with an exception.
#define MB_CRC_SIZE 2
#define MB_RESPONSE_CAPACITY (MAX_MB_FRAME - MB_CRC_SIZE)
#define MAX_SRV_CLIENTS 3 //how many clients should be able to connect to TCP server at the same time
#define MBAP_SIZE       6

// Status codes (match strucpp::debug::STATUS_* in debug_dispatch.hpp, kept
// as macros here so the Modbus layer doesn't have to include the C++
// runtime header when the rest of the protocol is C-style).
#define MB_DEBUG_SUCCESS                 0x7E
#define MB_DEBUG_ERROR_OUT_OF_BOUNDS     0x81
#define MB_DEBUG_ERROR_OUT_OF_MEMORY     0x82
// License storage semantic states. The editor distinguishes all three: EMPTY and
// CORRUPT both mean "recover from the backend", while UNSUPPORTED means the board
// cannot hold a license at all and buying one would not help. They don't collide
// with Modbus exceptions (0x01-0x04) nor 0x7E/0x81/0x82.
#define MB_DEBUG_LIC_EMPTY               0x83
#define MB_DEBUG_LIC_CORRUPT             0x84
// No license-store backend on this board (weak default): the licensing FCs
// degrade gracefully instead of failing as a transport error.
#define MB_DEBUG_LIC_UNSUPPORTED         0x85
// MB_FC_PLC_SET_STATE only: a RUN request was refused because the hardware mode
// switch reads STOP. The editor turns this into a "flip the switch to RUN"
// warning rather than a generic failure. It doesn't collide with Modbus
// exceptions (0x01-0x04) nor 0x7E/0x81/0x82.
#define MB_PLC_CTRL_REFUSED_SWITCH       0x86
// MB_FC_REBOOT_BOOTLOADER only: well-formed but refused because the device's
// programming lock is engaged. Not an error code, because the editor keeps
// asking for a few seconds while the user clears the lock at the device.
#define MB_REFUSED_LOCKED                0x6C
// MB_FC_PROVISION_BOARD_ID only: refused because the board already has an ID
// (factory ID or a generated one already stored).
#define MB_BOARD_ID_TAKEN                0x88

// Modbus registers struct
// What a Modbus slave is, on this firmware: an id. The register banks that used
// to live here are gone -- every FC addresses the process image directly, so
// the values have one home (the IEC program's variables) instead of two, and
// there is nothing left to keep in step between them.
struct MBinfo {
    uint8_t slaveid;
};

//Function Codes
enum {
    MB_FC_READ_COILS       = 0x01, // Read Coils (Output) Status 0xxxx
    MB_FC_READ_INPUT_STAT  = 0x02, // Read Input Status (Discrete Inputs) 1xxxx
    MB_FC_READ_REGS        = 0x03, // Read Holding Registers 4xxxx
    MB_FC_READ_INPUT_REGS  = 0x04, // Read Input Registers 3xxxx
    MB_FC_WRITE_COIL       = 0x05, // Write Single Coil (Output) 0xxxx
    MB_FC_WRITE_REG        = 0x06, // Preset Single Register 4xxxx
    MB_FC_WRITE_COILS      = 0x0F, // Write Multiple Coils (Outputs) 0xxxx
    MB_FC_WRITE_REGS       = 0x10, // Write block of contiguous registers 4xxxx
    MB_FC_DEBUG_INFO       = 0x41, // Request debug variables count
    MB_FC_DEBUG_SET        = 0x42, // Debug set trace (force variable)
    MB_FC_DEBUG_GET        = 0x43, // Debug get trace (read variables)
    MB_FC_DEBUG_GET_LIST   = 0x44, // Debug get trace list (read list of variables)
    MB_FC_DEBUG_GET_MD5    = 0x45, // Debug get current program MD5
    MB_FC_DEBUG_GET_STATUS = 0x46, // Debug get PLC status (running, scan tick, uptime)
    MB_FC_DEBUG_GET_VERSION = 0x47, // Debug get runtime firmware version
    MB_FC_DEBUG_GET_DEVICE_ID = 0x48, // Debug get this board's licensing device_id
    MB_FC_DEBUG_WRITE_LICENSE = 0x49, // Debug write license blob to on-device storage
    MB_FC_DEBUG_READ_LICENSE  = 0x4A, // Debug read license blob from on-device storage
    MB_FC_PLC_SET_STATE       = 0x4B, // Set the runtime run/stop state
    MB_FC_REBOOT_BOOTLOADER   = 0x4C, // Reboot the device into its firmware bootloader (magic-guarded)
    MB_FC_GET_LOCK_STATE      = 0x4D, // Read the device's programming-lock state (read-only)
    // Store a generated board ID once (write-once).
    MB_FC_PROVISION_BOARD_ID  = 0x4E,
#ifdef HMI_TEST_READOUT
    MB_FC_HMI_GET_DL          = 0x4F, // Tests only: read the HMI's current display list in chunks
    MB_FC_HMI_GET_STATS       = 0x50, // Tests only: read the HMI task's counters
#endif
#ifdef LOOP_TEST_READOUT
    MB_FC_LOOP_GET_STATS      = 0x51, // Tests only: read the PLC loop's scan timing and TLS handshake counts
#endif
};

//Exception Codes
enum {
    MB_EX_ILLEGAL_FUNCTION = 0x01, // Function Code not Supported
    MB_EX_ILLEGAL_ADDRESS  = 0x02, // Output Address not exists
    MB_EX_ILLEGAL_VALUE    = 0x03, // Output Value not in Range
    MB_EX_SLAVE_FAILURE    = 0x04, // Slave Device Fails to process request
};

#endif
