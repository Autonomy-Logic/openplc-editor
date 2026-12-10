// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
harness_mbedtls_user_config.h - the pinned host mbedTLS of the harness set as
the esp32:esp32 core 3.3.10 builds its own (sdkconfig): TLS 1.2 only, no time
and date (no certificate validity read from a clock) and no threading layer.
run.mjs builds the library and every firmware unit with it through
MBEDTLS_USER_CONFIG_FILE.
*/

#undef MBEDTLS_SSL_PROTO_TLS1_3
#undef MBEDTLS_SSL_TLS1_3_COMPATIBILITY_MODE
#undef MBEDTLS_SSL_EARLY_DATA
#undef MBEDTLS_SSL_RECORD_SIZE_LIMIT
#undef MBEDTLS_HAVE_TIME_DATE
#undef MBEDTLS_THREADING_C
