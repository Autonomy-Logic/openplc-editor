// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/*
lwip/sockets.h for the broker run: the lwIP socket calls of the ESP32 core
mapped onto the computer's POSIX sockets, so the real baremetal_net
Connection (lwIP branch) reaches a real broker.
*/

#ifndef MQTT_BM_POSIX_LWIP_SOCKETS_H
#define MQTT_BM_POSIX_LWIP_SOCKETS_H

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/types.h>
#pragma push_macro("getpid")
#undef getpid
#include <unistd.h>
#pragma pop_macro("getpid")

/** socket(). */
static inline int lwip_socket(int domain, int type, int protocol)
{
    return socket(domain, type, protocol);
}

/** connect(). */
static inline int lwip_connect(int s, const struct sockaddr *name, socklen_t namelen)
{
    return connect(s, name, namelen);
}

/** select(). */
static inline int lwip_select(int maxfdp1, fd_set *readset, fd_set *writeset, fd_set *exceptset, struct timeval *timeout)
{
    return select(maxfdp1, readset, writeset, exceptset, timeout);
}

/** getsockopt(). */
static inline int lwip_getsockopt(int s, int level, int optname, void *optval, socklen_t *optlen)
{
    return getsockopt(s, level, optname, optval, optlen);
}

/** recv(). */
static inline ssize_t lwip_recv(int s, void *mem, size_t len, int flags)
{
    return recv(s, mem, len, flags);
}

/** send(), never raising SIGPIPE on a connection the broker closed. */
static inline ssize_t lwip_send(int s, const void *dataptr, size_t size, int flags)
{
    return send(s, dataptr, size, flags | MSG_NOSIGNAL);
}

/** close(). */
static inline int lwip_close(int s)
{
    return close(s);
}

#endif
