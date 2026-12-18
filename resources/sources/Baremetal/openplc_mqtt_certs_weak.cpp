// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
#include "openplc_mqtt.h"

/** Weak empty certificate table: one zeroed entry, never read while the count is 0. A generated table overrides it. */
__attribute__((weak)) extern const openplc_project_cert openplc_project_certs[1] = {{NULL, 0, NULL, 0}};

/** Weak certificate count of 0, overridden with the generated table's count. */
__attribute__((weak)) extern const size_t openplc_project_certs_count = 0;
