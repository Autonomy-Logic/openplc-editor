// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
lwip/sockets.h for the host harness: the lwIP socket calls of the ESP32 core
over scripted peers. A connect is always in progress first, select() reports
the socket writable once the peer answered (or refused, SO_ERROR then says
ECONNREFUSED) and while the peer takes bytes, and send() takes at most what
the peer has room for.
*/

#ifndef MQTT_BM_LWIP_SOCKETS_H
#define MQTT_BM_LWIP_SOCKETS_H

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/types.h>

#ifdef __cplusplus
extern "C" {
#endif

int lwip_socket(int domain, int type, int protocol);
int lwip_connect(int s, const struct sockaddr *name, socklen_t namelen);
int lwip_select(int maxfdp1, fd_set *readset, fd_set *writeset, fd_set *exceptset, struct timeval *timeout);
int lwip_getsockopt(int s, int level, int optname, void *optval, socklen_t *optlen);
ssize_t lwip_recv(int s, void *mem, size_t len, int flags);
ssize_t lwip_send(int s, const void *dataptr, size_t size, int flags);
int lwip_close(int s);
int harness_lwip_fcntl(int s, int cmd, ...);

#ifdef __cplusplus
}
#endif

#define fcntl harness_lwip_fcntl

#endif
