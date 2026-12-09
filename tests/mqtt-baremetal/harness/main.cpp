// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
main.cpp - the entry of every harness program. It stays apart from the units
that include Arduino.h, whose ArduinoCore-API declares a weak C `int main()`
that a `main(int, char **)` beside it would conflict with.
*/

/** The program itself: the test registry (harness.cpp) or the broker run's loop (demo_main.cpp). */
int harness_main(int argc, char **argv);

int main(int argc, char **argv)
{
    return harness_main(argc, argv);
}
