// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/* The avr-libc conversions ArduinoCore-API's String expects from the toolchain, which a computer's libc lacks. */

#include <stdio.h>

#include "api/deprecated-avr-comp/avr/dtostrf.h"
#include "api/itoa.h"

namespace {

/** Writes `value` in `radix` (2 to 36) to `out`, with a minus sign first when `negative`. */
char *unsigned_to_text(unsigned long value, bool negative, char *out, int radix)
{
    char digits[sizeof(unsigned long) * 8 + 1];
    int n = 0;
    if (radix < 2 || radix > 36)
    {
        out[0] = '\0';
        return out;
    }
    do
    {
        const unsigned long digit = value % (unsigned long)radix;
        digits[n++] = (char)(digit < 10 ? '0' + digit : 'a' + digit - 10);
        value /= (unsigned long)radix;
    } while (value != 0);
    char *p = out;
    if (negative)
        *p++ = '-';
    while (n > 0)
        *p++ = digits[--n];
    *p = '\0';
    return out;
}

}

extern "C" char *itoa(int value, char *string, int radix)
{
    return ltoa(value, string, radix);
}

extern "C" char *ltoa(long value, char *string, int radix)
{
    const bool negative = value < 0 && radix == 10;
    const unsigned long magnitude = negative ? 0UL - (unsigned long)value : (unsigned long)value;
    return unsigned_to_text(magnitude, negative, string, radix);
}

extern "C" char *utoa(unsigned value, char *string, int radix)
{
    return unsigned_to_text(value, false, string, radix);
}

extern "C" char *ultoa(unsigned long value, char *string, int radix)
{
    return unsigned_to_text(value, false, string, radix);
}

extern "C" char *dtostrf(double val, signed char width, unsigned char prec, char *sout)
{
    snprintf(sout, 64, "%*.*f", (int)width, (int)prec, val);
    return sout;
}
