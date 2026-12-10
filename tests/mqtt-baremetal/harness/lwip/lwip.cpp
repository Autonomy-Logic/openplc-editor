// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®

#include "lwip/sockets.h"

#include <stdarg.h>
#include <string.h>

#include <algorithm>

#include "harness.h"

namespace {

const int FIRST_FD = 3;
const int SOCKETS = 8;

/** State of one fake socket. */
enum State
{
    FREE,
    OPEN,
    PENDING,
    REFUSED,
    CONNECTED
};

/** One fake lwIP socket. */
struct Socket
{
    State state = FREE;
    int flags = 0;
    harness::Peer *peer = nullptr;
    uint64_t until_us = 0;
};

Socket g_sockets[SOCKETS];

Socket *socket_of(int fd)
{
    if (fd < FIRST_FD || fd >= FIRST_FD + SOCKETS || g_sockets[fd - FIRST_FD].state == FREE)
        return nullptr;
    return &g_sockets[fd - FIRST_FD];
}

/** A pending connect completes once its time has come. */
void advance(Socket *k)
{
    if (k->state == PENDING && harness::now_us() >= k->until_us)
    {
        k->state = CONNECTED;
        harness::peer_established(k->peer);
    }
}

}

extern "C" int lwip_socket(int domain, int type, int)
{
    harness::Lock lock;
    if (domain != AF_INET || type != SOCK_STREAM)
    {
        errno = EINVAL;
        return -1;
    }
    for (int i = 0; i < SOCKETS; i++)
    {
        if (g_sockets[i].state == FREE)
        {
            g_sockets[i] = Socket();
            g_sockets[i].state = OPEN;
            return FIRST_FD + i;
        }
    }
    errno = ENFILE;
    return -1;
}

extern "C" int lwip_connect(int s, const struct sockaddr *name, socklen_t)
{
    harness::Lock lock;
    Socket *k = socket_of(s);
    if (k == nullptr || k->state != OPEN)
    {
        errno = EBADF;
        return -1;
    }
    const struct sockaddr_in *peer = (const struct sockaddr_in *)name;
    uint8_t ip[4];
    memcpy(ip, &peer->sin_addr.s_addr, 4);
    harness::Peer *p = harness::peer_at(ip, ntohs(peer->sin_port));
    const harness::ConnectOutcome outcome = harness::peer_attempt(p);
    k->peer = p;
    k->state = outcome.refused ? REFUSED : PENDING;
    k->until_us = harness::now_us() + (uint64_t)outcome.after_ms * 1000u;
    errno = EINPROGRESS;
    return -1;
}

extern "C" int lwip_select(int maxfdp1, fd_set *readset, fd_set *writeset, fd_set *exceptset, struct timeval *)
{
    harness::Lock lock;
    int ready = 0;
    for (int fd = 0; fd < maxfdp1; fd++)
    {
        Socket *k = socket_of(fd);
        if (writeset != nullptr && FD_ISSET(fd, writeset))
        {
            bool writable = false;
            if (k != nullptr)
            {
                advance(k);
                writable = k->state == REFUSED ||
                           (k->state == CONNECTED && (k->peer->tx_room > 0 || harness::peer_closed(k->peer)));
            }
            if (writable)
                ready++;
            else
                FD_CLR(fd, writeset);
        }
        if (readset != nullptr && FD_ISSET(fd, readset))
        {
            const bool readable =
                k != nullptr && k->state == CONNECTED && (harness::peer_due(k->peer) > 0 || harness::peer_closed(k->peer));
            if (readable)
                ready++;
            else
                FD_CLR(fd, readset);
        }
        if (exceptset != nullptr)
            FD_CLR(fd, exceptset);
    }
    return ready;
}

extern "C" int lwip_getsockopt(int s, int level, int optname, void *optval, socklen_t *optlen)
{
    harness::Lock lock;
    Socket *k = socket_of(s);
    if (k == nullptr || level != SOL_SOCKET || optname != SO_ERROR || *optlen < (socklen_t)sizeof(int))
    {
        errno = EINVAL;
        return -1;
    }
    advance(k);
    const int error = k->state == REFUSED ? ECONNREFUSED : 0;
    memcpy(optval, &error, sizeof error);
    *optlen = sizeof error;
    return 0;
}

extern "C" ssize_t lwip_recv(int s, void *mem, size_t len, int)
{
    harness::Lock lock;
    Socket *k = socket_of(s);
    if (k == nullptr || k->state != CONNECTED)
    {
        errno = ENOTCONN;
        return -1;
    }
    const size_t got = harness::peer_take(k->peer, (uint8_t *)mem, len);
    if (got > 0)
        return (ssize_t)got;
    if (harness::peer_eof(k->peer))
        return 0;
    errno = EWOULDBLOCK;
    return -1;
}

extern "C" ssize_t lwip_send(int s, const void *dataptr, size_t size, int)
{
    harness::Lock lock;
    Socket *k = socket_of(s);
    if (k == nullptr || k->state != CONNECTED)
    {
        errno = ENOTCONN;
        return -1;
    }
    if (harness::peer_closed(k->peer))
    {
        errno = ECONNRESET;
        return -1;
    }
    if (k->peer->tx_room == 0)
    {
        errno = EWOULDBLOCK;
        return -1;
    }
    const size_t taken = std::min(size, k->peer->tx_room);
    harness::peer_receive(k->peer, (const uint8_t *)dataptr, taken);
    if (k->peer->tx_room != SIZE_MAX)
        k->peer->tx_room -= taken;
    return (ssize_t)taken;
}

extern "C" int lwip_close(int s)
{
    harness::Lock lock;
    Socket *k = socket_of(s);
    if (k == nullptr)
    {
        errno = EBADF;
        return -1;
    }
    if (k->peer != nullptr && k->peer->open)
        harness::peer_client_closed(k->peer);
    *k = Socket();
    return 0;
}

extern "C" int harness_lwip_fcntl(int s, int cmd, ...)
{
    harness::Lock lock;
    Socket *k = socket_of(s);
    if (k == nullptr)
    {
        errno = EBADF;
        return -1;
    }
    if (cmd == F_GETFL)
        return k->flags;
    if (cmd == F_SETFL)
    {
        va_list args;
        va_start(args, cmd);
        k->flags = va_arg(args, int);
        va_end(args);
        return 0;
    }
    errno = EINVAL;
    return -1;
}
