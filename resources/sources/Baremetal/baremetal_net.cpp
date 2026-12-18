// SPDX-License-Identifier: GPL-3.0-only
/*
baremetal_net.cpp - the concrete network adapter every protocol server shares
Copyright (c) 2026 Autonomy®

The only translation unit in the runtime's protocol layers that touches a
network class. See baremetal_net.h for why the seam exists and why an
unrecognised target is a hard #error rather than a fallback.
*/

#include "baremetal_net.h"

#if BM_NET_ENABLED

#include "opcua_log.h"

#if BM_NET_OUTBOUND_SLOTS > 0 && defined(BOARD_ESP32) && defined(MBTCP_ETHERNET)
    #include <ETH.h>
#endif

#if BM_NET_OUTBOUND_SLOTS > 0 && BM_NET_CONNECT == BM_NET_CONNECT_W5X00
    #include <utility/w5100.h>
#endif

namespace bm_net {

#if defined(BM_NET_NINA)

NinaClient::NinaClient()
    : sock_(NO_SOCKET_AVAIL), timeout_ms_(0)
{
}

NinaClient::NinaClient(uint8_t sock)
    : sock_(sock), timeout_ms_(0)
{
}

void NinaClient::setConnectionTimeout(uint16_t timeout_ms)
{
    timeout_ms_ = timeout_ms;
}

int NinaClient::connect(IPAddress ip, uint16_t port)
{
    stop();
    sock_ = ServerDrv::getSocket();
    if (sock_ == NO_SOCKET_AVAIL)
        return 0;
    ServerDrv::startClient(nullptr, 0, uint32_t(ip), port, sock_, TCP_MODE, timeout_ms_);
    if (ServerDrv::getClientState(sock_) == ESTABLISHED)
        return 1;
    stop();
    return 0;
}

int NinaClient::connect(const char* host, uint16_t port)
{
    (void)host;
    (void)port;
    return 0;
}

size_t NinaClient::write(uint8_t b)
{
    return write(&b, 1);
}

size_t NinaClient::write(const uint8_t* buf, size_t size)
{
    if (sock_ == NO_SOCKET_AVAIL || size == 0 || size > 0xFFFFu)
    {
        setWriteError();
        return 0;
    }
    const uint16_t sent = ServerDrv::sendData(sock_, buf, (uint16_t)size);
    if (sent == 0)
        setWriteError();
    return sent;
}

int NinaClient::available()
{
    return sock_ == NO_SOCKET_AVAIL ? 0 : WiFiSocketBuffer.available(sock_);
}

int NinaClient::read()
{
    uint8_t b = 0;
    return read(&b, 1) == 1 ? b : -1;
}

int NinaClient::read(uint8_t* buf, size_t size)
{
    return sock_ == NO_SOCKET_AVAIL ? 0 : WiFiSocketBuffer.read(sock_, buf, size);
}

int NinaClient::peek()
{
    return sock_ == NO_SOCKET_AVAIL ? -1 : WiFiSocketBuffer.peek(sock_);
}

void NinaClient::flush()
{
}

void NinaClient::stop()
{
    if (sock_ == NO_SOCKET_AVAIL)
        return;
    ServerDrv::stopClient(sock_);
    WiFiSocketBuffer.close(sock_);
    sock_ = NO_SOCKET_AVAIL;
}

uint8_t NinaClient::connected()
{
    if (sock_ == NO_SOCKET_AVAIL)
        return 0;
    if (available() > 0)
        return 1;
    return ServerDrv::getClientState(sock_) == ESTABLISHED ? 1 : 0;
}

NinaClient::operator bool()
{
    return sock_ != NO_SOCKET_AVAIL;
}

uint16_t NinaClient::port()
{
    if (sock_ == NO_SOCKET_AVAIL)
        return 0;
    uint8_t remote_ip[4] = {0};
    uint8_t remote_port[2] = {0};
    WiFiDrv::getRemoteData(sock_, remote_ip, remote_port);
    return (uint16_t)((remote_port[0] << 8) + remote_port[1]);
}

NinaServer::NinaServer(uint16_t port)
    : port_(port), sock_(NO_SOCKET_AVAIL), last_sock_(NO_SOCKET_AVAIL)
{
}

void NinaServer::begin()
{
    if (sock_ != NO_SOCKET_AVAIL)
        return;
    sock_ = ServerDrv::getSocket();
    if (sock_ != NO_SOCKET_AVAIL)
        ServerDrv::startServer(port_, sock_);
}

NinaClient NinaServer::accept()
{
    if (sock_ == NO_SOCKET_AVAIL)
        return NinaClient();
    return NinaClient(ServerDrv::availServer(sock_, true));
}

NinaClient NinaServer::available()
{
    if (sock_ == NO_SOCKET_AVAIL)
        return NinaClient();
    if (last_sock_ != NO_SOCKET_AVAIL)
    {
        NinaClient last(last_sock_);
        if (last.connected() && last.available() > 0)
            return last;
    }
    const uint8_t sock = ServerDrv::availServer(sock_);
    if (sock == NO_SOCKET_AVAIL)
        return NinaClient();
    last_sock_ = sock;
    return NinaClient(sock);
}

#endif

#if BM_NET_OUTBOUND_SLOTS > 0
namespace {

/** Overload ranks for the library-shape helpers below: the highest one that compiles wins. */
struct rank0 {};
struct rank1 : rank0 {};
struct rank2 : rank1 {};

/** The pass's connect attempt has been granted. */
bool g_connect_claimed = false;

/** An outbound connection was closed in this pass. */
bool g_closed_this_pass = false;

/** An open outbound connection was closed: no connect is granted for the rest of the pass. */
void note_closed()
{
    g_closed_this_pass = true;
}

}
#endif

#if BM_NET_OUTBOUND_SLOTS > 0 && BM_NET_CONNECT == BM_NET_CONNECT_CLIENT && !defined(BM_NET_NINA)
namespace {

/** Whether `need` bytes can be queued on `client` without blocking. */
bool room_for(bm_client_impl_t& client, size_t need)
{
    const int room = client.availableForWrite();
    return room > 0 && (size_t)room >= need;
}

/** Whether `A` and `B` are the same type. */
template <typename A, typename B>
struct same_type
{
    static const bool value = false;
};

/** Whether `A` and `B` are the same type: they are. */
template <typename A>
struct same_type<A, A>
{
    static const bool value = true;
};

/** Whether client type `C` declares its own availableForWrite() instead of inheriting Print's, which reports 0. */
template <typename C>
struct metered_client
{
    static const bool value = !same_type<decltype(&C::availableForWrite), decltype(&Print::availableForWrite)>::value;
};

}
#endif

#if BM_NET_MAX_CLIENTS > 0

namespace {

/** Client storage, shared by every listener.
 *
 *  Concrete objects, not `Client*`, and owned here because every Arduino
 *  server's `accept()` returns a client by value, so a pointer handed upward has
 *  to point at storage that outlives the call. `in_use` rather than
 *  `connected()` because a slot stays ours between the peer closing and the
 *  server noticing. */
struct Slot
{
    bm_client_impl_t client;
    bool             in_use;
    uint8_t          owner;   // which Listener took it
};

Slot g_slots[BM_NET_MAX_CLIENTS];
bool g_pool_ready = false;

/** Listener ids are handed out in construction order. Kept here rather than on
 *  the Listener because the admission test has to ask about the other
 *  listeners. */
#define BM_NET_MAX_LISTENERS 4
uint8_t g_next_listener_id = 0;
uint8_t g_reserves[BM_NET_MAX_LISTENERS] = { 0, 0, 0, 0 };

/** How many slots one listener currently holds. */
uint8_t held_by(uint8_t owner)
{
    uint8_t n = 0;
    for (uint8_t i = 0; i < BM_NET_MAX_CLIENTS; i++)
        if (g_slots[i].in_use && g_slots[i].owner == owner)
            n++;
    return n;
}

/** How many slots are free. */
uint8_t free_slots()
{
    uint8_t n = 0;
    for (uint8_t i = 0; i < BM_NET_MAX_CLIENTS; i++)
        if (!g_slots[i].in_use)
            n++;
    return n;
}

/** Slots that must stay available so every other listener can still reach its
 *  floor. */
uint8_t owed_to_others(uint8_t me)
{
    uint8_t owed = 0;
    for (uint8_t l = 0; l < g_next_listener_id && l < BM_NET_MAX_LISTENERS; l++)
    {
        if (l == me)
            continue;
        const uint8_t held = held_by(l);
        if (held < g_reserves[l])
            owed = (uint8_t)(owed + (g_reserves[l] - held));
    }
    return owed;
}

void ensure_pool()
{
    if (g_pool_ready)
        return;
    for (uint8_t i = 0; i < BM_NET_MAX_CLIENTS; i++)
        g_slots[i].in_use = false;
    g_pool_ready = true;
}

} // namespace

Listener::Listener(uint16_t port, uint8_t reserve)
    : impl_(port), started_(false), reserve_(reserve), id_(g_next_listener_id)
{
    if (g_next_listener_id < BM_NET_MAX_LISTENERS)
        g_reserves[g_next_listener_id] = reserve;
    g_next_listener_id++;
}

bool Listener::begin()
{
    if (started_)
        return true;

    ensure_pool();

    // No Ethernet.begin() / WiFi.begin() here: the interface is already up,
    // configured by Modbus TCP from the project's network screen before the PLC
    // started scanning. Re-initialising it would reset the link out from under a
    // live Modbus session and, on a static-IP build, put two claims on one address.
    impl_.begin();
    started_ = true;
    return true;
}

Client* Listener::accept()
{
    if (!started_)
        return nullptr;

    // accept(), not available(). available() hands back any established
    // connection, round-robin, whether or not it is new, so a server keeping
    // per-connection state cannot tell an arrival from a peer it already holds.
    // accept() hands each connection over exactly once, which is what Arduino
    // Ethernet >= 2.0 and the ESP32 core both settled on.
    bm_client_impl_t incoming = impl_.accept();
    if (!incoming)
        return nullptr;

    // Below our own floor we are always served. Above it we may take a slot only
    // if that still leaves every other listener able to reach its floor;
    // otherwise a protocol in a reconnect burst empties the pool under a quieter one.
    const uint8_t mine = held_by(id_);
    if (mine >= reserve_ && free_slots() <= owed_to_others(id_))
    {
        // Nothing left. Drop it now rather than leaving it half-accepted: a
        // client refused at the TCP layer retries immediately, and a connection
        // we neither serve nor close sits in the backlog.
        OPCUA_LOG("[net] accept REFUSED (listener %u holds %u/%u, %u free, %u owed)",
                  (unsigned)id_, (unsigned)mine, (unsigned)reserve_,
                  (unsigned)free_slots(), (unsigned)owed_to_others(id_));
        incoming.stop();
        return nullptr;
    }

    for (uint8_t i = 0; i < BM_NET_MAX_CLIENTS; i++)
    {
        if (!g_slots[i].in_use)
        {
            g_slots[i].client = incoming;
            g_slots[i].in_use = true;
            g_slots[i].owner  = id_;
            OPCUA_LOG("[net] accepted port=%d -> slot %u (listener %u)",
                      incoming.port(), (unsigned)i, (unsigned)id_);
            return &g_slots[i].client;
        }
    }

    OPCUA_LOG("[net] accept REFUSED (no free slot)");
    incoming.stop();
    return nullptr;
}

void Listener::end()
{
    started_ = false;
}

bool can_send(const Client* client, size_t need)
{
    if (client == nullptr)
        return false;
    for (uint8_t i = 0; i < BM_NET_MAX_CLIENTS; i++)
    {
        if (g_slots[i].in_use &&
            static_cast<const Client*>(&g_slots[i].client) == client)
        {
            // The concrete type is the whole reason this lives here.
#if defined(BM_NET_NINA)
            return need <= 0xFFFFu;
#else
            const int room = g_slots[i].client.availableForWrite();
            return room > 0 && (size_t)room >= need;
#endif
        }
    }
    return false;
}

void release(Client* client)
{
    if (client == nullptr)
        return;
    for (uint8_t i = 0; i < BM_NET_MAX_CLIENTS; i++)
    {
        if (g_slots[i].in_use && static_cast<Client*>(&g_slots[i].client) == client)
        {
            // Unconditional. A handle whose slot was recycled under us is
            // detected inside EthernetClient, where stop() is a no-op rather
            // than a teardown of whoever owns the slot now.
            g_slots[i].client.stop();
            g_slots[i].in_use = false;
            return;
        }
    }
}

#endif

void poll()
{
    // Every adapter selected in baremetal_net.h drives its stack from an
    // interrupt, so there is nothing cooperative to service here today. The hook
    // is kept so callers never have to learn which stack they are on.
}

#if BM_NET_MAX_CLIENTS > 0
void close_all()
{
    if (!g_pool_ready)
        return;
    for (uint8_t i = 0; i < BM_NET_MAX_CLIENTS; i++)
    {
        if (g_slots[i].in_use)
        {
            g_slots[i].client.stop();
            g_slots[i].in_use = false;
        }
    }
}
#endif

#if BM_NET_OUTBOUND_SLOTS > 0
void pass_begin()
{
    g_connect_claimed = false;
    g_closed_this_pass = false;
}

bool claim_connect()
{
    if (g_connect_claimed || g_closed_this_pass)
        return false;
    g_connect_claimed = true;
    return true;
}

bool link_up()
{
#if defined(BOARD_LOGO8)
    return true;
#elif defined(BOARD_ESP32) && defined(MBTCP_ETHERNET)
    return ETH.linkUp() && ETH.localIP() != IPAddress((uint32_t)0);
#elif defined(BOARD_ESP32)
    return WiFi.status() == WL_CONNECTED && WiFi.STA.connected() && WiFi.STA.linkUp() &&
           WiFi.localIP() != IPAddress((uint32_t)0);
#elif defined(BOARD_ESP8266) || defined(BM_NET_NINA) || \
      ((defined(BOARD_PICOW) || defined(BOARD_PORTENTA)) && defined(MBTCP_WIFI))
    return WiFi.status() == WL_CONNECTED;
#elif defined(MBETH_MBED_LWIP) || (defined(MBETH_SPI) && defined(MBTCP_ETH_ENC28J60))
    return true;
#elif defined(MBETH_SPI)
    return Ethernet.linkStatus() != LinkOFF;
#else
    return WiFi.status() == WL_CONNECTED;
#endif
}

void Connection::fail()
{
    close();
    status_ = BM_CONN_FAILED;
}

ConnStatus Connection::poll()
{
#if BM_NET_CONNECT != BM_NET_CONNECT_CLIENT
    if (status_ == BM_CONN_PENDING)
        advance();
#endif
    return status_;
}
#endif

#if MQTT_ENABLED
namespace {

/** Reads the MAC through an interface whose call is `macAddress(mac)`. */
template <typename N>
auto read_mac(N& net, uint8_t* mac, rank1) -> decltype(net.macAddress(mac), void())
{
    net.macAddress(mac);
}

/** Reads the MAC through an interface whose call is `MACAddress(mac)`. */
template <typename N>
auto read_mac(N& net, uint8_t* mac, rank0) -> decltype(net.MACAddress(mac), void())
{
    net.MACAddress(mac);
}

}

void mac_address(uint8_t mac[6])
{
    for (uint8_t i = 0; i < 6; i++)
        mac[i] = 0;
    read_mac(BM_NET_INTERFACE, mac, rank1());
}
#endif

} // namespace bm_net

#if BM_NET_OUTBOUND_SLOTS > 0 && BM_NET_CONNECT == BM_NET_CONNECT_LWIP

#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <lwip/sockets.h>

namespace bm_net {

namespace {

/** Whether `fd` would take more bytes now, asked without waiting. */
bool writable(int fd)
{
    fd_set set;
    FD_ZERO(&set);
    FD_SET(fd, &set);
    struct timeval none;
    none.tv_sec = 0;
    none.tv_usec = 0;
    return lwip_select(fd + 1, NULL, &set, NULL, &none) > 0 && FD_ISSET(fd, &set);
}

/** Whether the last socket call failed only because it would have had to wait. */
bool would_block()
{
    return errno == EWOULDBLOCK || errno == EAGAIN;
}

}

Connection::Connection()
    : status_(BM_CONN_CLOSED), started_ms_(0), timeout_ms_(0), fd_(-1)
{
}

bool Connection::start(const uint8_t ip[4], uint16_t port, uint32_t timeout_ms)
{
    close();
    started_ms_ = millis();
    timeout_ms_ = timeout_ms;

    fd_ = lwip_socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (fd_ < 0)
    {
        fail();
        return false;
    }
    const int flags = fcntl(fd_, F_GETFL, 0);
    if (flags < 0 || fcntl(fd_, F_SETFL, flags | O_NONBLOCK) < 0)
    {
        fail();
        return false;
    }

    struct sockaddr_in peer;
    memset(&peer, 0, sizeof(peer));
    peer.sin_family = AF_INET;
    peer.sin_port = htons(port);
    memcpy(&peer.sin_addr.s_addr, ip, 4);

    if (lwip_connect(fd_, (struct sockaddr*)&peer, sizeof(peer)) == 0)
    {
        status_ = BM_CONN_CONNECTED;
        return true;
    }
    if (errno != EINPROGRESS)
    {
        fail();
        return false;
    }
    status_ = BM_CONN_PENDING;
    return true;
}

void Connection::advance()
{
    if (writable(fd_))
    {
        int error = 0;
        socklen_t size = sizeof(error);
        if (lwip_getsockopt(fd_, SOL_SOCKET, SO_ERROR, &error, &size) < 0 || error != 0)
            fail();
        else
            status_ = BM_CONN_CONNECTED;
        return;
    }
    if ((uint32_t)(millis() - started_ms_) >= timeout_ms_)
        fail();
}

int Connection::recv_now(uint8_t* buf, size_t cap)
{
    if (fd_ < 0)
        return -1;
    if (cap == 0)
        return 0;
    const int got = lwip_recv(fd_, buf, cap, MSG_DONTWAIT);
    if (got > 0)
        return got;
    if (got < 0 && would_block())
        return 0;
    return -1;
}

int Connection::read(uint8_t* buf, size_t cap)
{
    if (status_ != BM_CONN_CONNECTED)
        return -1;
    const int got = recv_now(buf, cap);
    if (got >= 0)
        return got;
    fail();
    return -1;
}

SendResult Connection::send(const uint8_t* buf, size_t len)
{
    if (status_ != BM_CONN_CONNECTED)
        return BM_SEND_LOST;
    if (!writable(fd_))
        return BM_SEND_NO_ROOM;
    const int sent = lwip_send(fd_, buf, len, MSG_DONTWAIT);
    if (sent >= 0 && (size_t)sent == len)
        return BM_SEND_OK;
    if (sent < 0 && would_block())
        return BM_SEND_NO_ROOM;
    fail();
    return BM_SEND_LOST;
}

int32_t Connection::send_now(const uint8_t* buf, size_t len)
{
    if (fd_ < 0)
        return -1;
    if (len == 0)
        return 0;
    const int sent = lwip_send(fd_, buf, len, MSG_DONTWAIT);
    if (sent > 0)
        return (int32_t)sent;
    if (sent < 0 && would_block())
        return 0;
    return -1;
}

int32_t Connection::send_some(const uint8_t* buf, size_t len)
{
    if (status_ != BM_CONN_CONNECTED)
        return -1;
    const int32_t sent = send_now(buf, len);
    if (sent >= 0)
        return sent;
    fail();
    return -1;
}

void Connection::close()
{
    if (fd_ >= 0)
    {
        lwip_close(fd_);
        fd_ = -1;
        note_closed();
    }
    status_ = BM_CONN_CLOSED;
}

}

#elif BM_NET_OUTBOUND_SLOTS > 0 && BM_NET_CONNECT == BM_NET_CONNECT_MBED

namespace bm_net {

Connection::Connection()
    : status_(BM_CONN_CLOSED), started_ms_(0), timeout_ms_(0), open_(false)
{
}

bool Connection::start(const uint8_t ip[4], uint16_t port, uint32_t timeout_ms)
{
    close();
    started_ms_ = millis();
    timeout_ms_ = timeout_ms;

    NetworkInterface* const network = BM_NET_MBED_NETWORK();
    if (network == nullptr || socket_.open(network) != NSAPI_ERROR_OK)
    {
        fail();
        return false;
    }
    open_ = true;
    socket_.set_blocking(false);
    peer_.set_ip_bytes(ip, NSAPI_IPv4);
    peer_.set_port(port);
    status_ = BM_CONN_PENDING;
    advance();
    return status_ != BM_CONN_FAILED;
}

void Connection::advance()
{
    const nsapi_error_t result = socket_.connect(peer_);
    if (result == NSAPI_ERROR_OK || result == NSAPI_ERROR_IS_CONNECTED)
    {
        status_ = BM_CONN_CONNECTED;
        return;
    }
    if (result != NSAPI_ERROR_IN_PROGRESS && result != NSAPI_ERROR_ALREADY &&
        result != NSAPI_ERROR_WOULD_BLOCK)
    {
        fail();
        return;
    }
    if ((uint32_t)(millis() - started_ms_) >= timeout_ms_)
        fail();
}

int Connection::read(uint8_t* buf, size_t cap)
{
    if (status_ != BM_CONN_CONNECTED)
        return -1;
    if (cap == 0)
        return 0;
    const nsapi_size_or_error_t got = socket_.recv(buf, cap);
    if (got > 0)
        return (int)got;
    if (got == NSAPI_ERROR_WOULD_BLOCK)
        return 0;
    fail();
    return -1;
}

SendResult Connection::send(const uint8_t* buf, size_t len)
{
    if (status_ != BM_CONN_CONNECTED)
        return BM_SEND_LOST;
    const nsapi_size_or_error_t sent = socket_.send(buf, len);
    if (sent >= 0 && (size_t)sent == len)
        return BM_SEND_OK;
    if (sent == NSAPI_ERROR_WOULD_BLOCK)
        return BM_SEND_NO_ROOM;
    fail();
    return BM_SEND_LOST;
}

int32_t Connection::send_some(const uint8_t* buf, size_t len)
{
    if (status_ != BM_CONN_CONNECTED)
        return -1;
    if (len == 0)
        return 0;
    const nsapi_size_or_error_t sent = socket_.send(buf, len);
    if (sent > 0)
        return (int32_t)sent;
    if (sent == NSAPI_ERROR_WOULD_BLOCK || sent == 0)
        return 0;
    fail();
    return -1;
}

void Connection::close()
{
    if (open_)
    {
        socket_.close();
        open_ = false;
        note_closed();
    }
    status_ = BM_CONN_CLOSED;
}

}

#elif BM_NET_OUTBOUND_SLOTS > 0 && BM_NET_CONNECT == BM_NET_CONNECT_W5X00

namespace bm_net {

namespace {

/** Holds the SPI bus for the chip while in scope, as the Ethernet library does around every register access. */
class ChipBus
{
public:
    ChipBus() { SPI.beginTransaction(SPI_ETHERNET_SETTINGS); }
    ~ChipBus() { SPI.endTransaction(); }
};

/** Lowest local TCP port of an outbound socket; the range runs to 65535. */
const uint16_t LOCAL_PORT_FIRST = 49152u;

/** Local TCP port of the last outbound socket, 0 before the first. */
uint16_t g_local_port = 0;

/** The next local TCP port for an outbound socket: the range starts at a point taken from the clock. */
uint16_t next_local_port()
{
    g_local_port = (uint16_t)(g_local_port + 1u);
    if (g_local_port < LOCAL_PORT_FIRST)
        g_local_port = (uint16_t)(LOCAL_PORT_FIRST + (micros() & 0x3FFFu));
    return g_local_port;
}

/** Sockets the chip has: four on a W5100 whatever MAX_SOCK_NUM says, MAX_SOCK_NUM otherwise; 0 with no chip. */
uint8_t chip_sockets()
{
    const uint8_t chip = W5100.getChip();
    if (chip == 0)
        return 0;
    return chip == 51 && MAX_SOCK_NUM > 4 ? 4 : MAX_SOCK_NUM;
}

/** A closed socket, else one still closing, which is closed now; MAX_SOCK_NUM when every socket is in use. */
uint8_t take_socket()
{
    const uint8_t count = chip_sockets();
    for (uint8_t s = 0; s < count; s++)
    {
        if (W5100.readSnSR(s) == SnSR::CLOSED)
            return s;
    }
    for (uint8_t s = 0; s < count; s++)
    {
        const uint8_t sr = W5100.readSnSR(s);
        if (sr == SnSR::LAST_ACK || sr == SnSR::TIME_WAIT || sr == SnSR::FIN_WAIT || sr == SnSR::CLOSING)
        {
            W5100.execCmdSn(s, Sock_CLOSE);
            return s;
        }
    }
    return MAX_SOCK_NUM;
}

/** A 16-bit size register of socket `s`, read until two reads agree. */
uint16_t stable_read(uint16_t (*reg)(SOCKET), uint8_t s)
{
    uint16_t value = reg(s);
    for (;;)
    {
        const uint16_t again = reg(s);
        if (again == value)
            return value;
        value = again;
    }
}

/** Copies `len` received bytes of socket `s` from chip offset `ptr` into `dst`, in two parts across the buffer end. */
void read_chip(uint8_t s, uint16_t ptr, uint8_t* dst, uint16_t len)
{
    const uint16_t offset = (uint16_t)(ptr & W5100.SMASK);
    const uint16_t at = (uint16_t)(W5100.RBASE(s) + offset);
    if (W5100.hasOffsetAddressMapping() || offset + len <= W5100.SSIZE)
    {
        W5100.read(at, dst, len);
        return;
    }
    const uint16_t first = (uint16_t)(W5100.SSIZE - offset);
    W5100.read(at, dst, first);
    W5100.read(W5100.RBASE(s), dst + first, (uint16_t)(len - first));
}

/** Copies `len` bytes into the transmit buffer of socket `s` at its write pointer, in two parts across the
 *  buffer end, and moves the pointer past them. */
void write_chip(uint8_t s, const uint8_t* src, uint16_t len)
{
    const uint16_t ptr = W5100.readSnTX_WR(s);
    const uint16_t offset = (uint16_t)(ptr & W5100.SMASK);
    const uint16_t at = (uint16_t)(W5100.SBASE(s) + offset);
    if (W5100.hasOffsetAddressMapping() || offset + len <= W5100.SSIZE)
    {
        W5100.write(at, src, len);
    }
    else
    {
        const uint16_t first = (uint16_t)(W5100.SSIZE - offset);
        W5100.write(at, src, first);
        W5100.write(W5100.SBASE(s), src + first, (uint16_t)(len - first));
    }
    W5100.writeSnTX_WR(s, (uint16_t)(ptr + len));
}

/** Whether socket state `sr` carries data: established, or closed by the peer with bytes still to move. */
bool carries_data(uint8_t sr)
{
    return sr == SnSR::ESTABLISHED || sr == SnSR::CLOSE_WAIT;
}

}

Connection::Connection()
    : status_(BM_CONN_CLOSED), started_ms_(0), timeout_ms_(0), sock_(MAX_SOCK_NUM), sending_(false)
{
}

bool Connection::start(const uint8_t ip[4], uint16_t port, uint32_t timeout_ms)
{
    close();
    started_ms_ = millis();
    timeout_ms_ = timeout_ms;
    sending_ = false;
    bool opened = false;
    {
        ChipBus bus;
        const uint8_t s = take_socket();
        if (s < MAX_SOCK_NUM)
        {
            EthernetServer::server_port[s] = 0;
            W5100.writeSnMR(s, SnMR::TCP);
            W5100.writeSnIR(s, 0xFF);
            W5100.writeSnPORT(s, next_local_port());
            W5100.execCmdSn(s, Sock_OPEN);
            sock_ = s;
            if (W5100.readSnSR(s) == SnSR::INIT)
            {
                uint8_t peer[4] = {ip[0], ip[1], ip[2], ip[3]};
                W5100.writeSnDIPR(s, peer);
                W5100.writeSnDPORT(s, port);
                W5100.execCmdSn(s, Sock_CONNECT);
                opened = true;
            }
        }
    }
    status_ = BM_CONN_PENDING;
    if (!opened)
    {
        fail();
        return false;
    }
    return true;
}

void Connection::advance()
{
    uint8_t sr;
    {
        ChipBus bus;
        sr = W5100.readSnSR(sock_);
    }
    if (carries_data(sr))
        status_ = BM_CONN_CONNECTED;
    else if (sr == SnSR::CLOSED || (uint32_t)(millis() - started_ms_) >= timeout_ms_)
        fail();
}

int Connection::read(uint8_t* buf, size_t cap)
{
    if (status_ != BM_CONN_CONNECTED)
        return -1;
    int got = 0;
    bool lost = false;
    {
        ChipBus bus;
        const uint16_t received = stable_read(W5100Class::readSnRX_RSR, sock_);
        if (received == 0)
        {
            lost = W5100.readSnSR(sock_) != SnSR::ESTABLISHED;
        }
        else if (cap > 0)
        {
            const uint16_t take = cap < received ? (uint16_t)cap : received;
            const uint16_t ptr = W5100.readSnRX_RD(sock_);
            read_chip(sock_, ptr, buf, take);
            W5100.writeSnRX_RD(sock_, (uint16_t)(ptr + take));
            W5100.execCmdSn(sock_, Sock_RECV);
            got = take;
        }
    }
    if (lost)
    {
        fail();
        return -1;
    }
    return got;
}

int32_t Connection::queue(const uint8_t* buf, size_t len, bool whole)
{
    if (status_ != BM_CONN_CONNECTED)
        return -1;
    if (len == 0)
        return 0;
    int32_t taken = 0;
    bool lost = false;
    {
        ChipBus bus;
        if (!carries_data(W5100.readSnSR(sock_)))
        {
            lost = true;
        }
        else
        {
            if (sending_ && (W5100.readSnIR(sock_) & SnIR::SEND_OK) != 0)
            {
                W5100.writeSnIR(sock_, SnIR::SEND_OK);
                sending_ = false;
            }
            const uint16_t room = sending_ ? 0 : stable_read(W5100Class::readSnTX_FSR, sock_);
            const uint16_t take = len < room ? (uint16_t)len : room;
            if (take > 0 && (!whole || take == len))
            {
                write_chip(sock_, buf, take);
                W5100.execCmdSn(sock_, Sock_SEND);
                sending_ = true;
                taken = take;
            }
        }
    }
    if (lost)
    {
        fail();
        return -1;
    }
    return taken;
}

SendResult Connection::send(const uint8_t* buf, size_t len)
{
    const int32_t taken = queue(buf, len, true);
    if (taken < 0)
        return BM_SEND_LOST;
    return (size_t)taken == len ? BM_SEND_OK : BM_SEND_NO_ROOM;
}

int32_t Connection::send_some(const uint8_t* buf, size_t len)
{
    return queue(buf, len, false);
}

void Connection::close()
{
    if (sock_ < MAX_SOCK_NUM)
    {
        {
            ChipBus bus;
            W5100.execCmdSn(sock_, carries_data(W5100.readSnSR(sock_)) ? Sock_DISCON : Sock_CLOSE);
        }
        sock_ = MAX_SOCK_NUM;
        sending_ = false;
        note_closed();
    }
    status_ = BM_CONN_CLOSED;
}

}

#elif BM_NET_OUTBOUND_SLOTS > 0

namespace bm_net {

namespace {

/** Connect through a library overload that takes the timeout itself. */
template <typename C>
auto timed_connect(C& client, const IPAddress& ip, uint16_t port, uint32_t ms, rank2)
    -> decltype(client.connect(ip, port, (unsigned long)ms))
{
    return client.connect(ip, port, (unsigned long)ms);
}

/** Connect after setting the library's connection timeout, capped at its 16-bit range. */
template <typename C>
auto timed_connect(C& client, const IPAddress& ip, uint16_t port, uint32_t ms, rank1)
    -> decltype(client.setConnectionTimeout((uint16_t)ms), client.connect(ip, port))
{
    client.setConnectionTimeout((uint16_t)(ms > 0xFFFFu ? 0xFFFFu : ms));
    return client.connect(ip, port);
}

/** Connect after setting the stream timeout, which the library's connect waits on. */
template <typename C>
int timed_connect(C& client, const IPAddress& ip, uint16_t port, uint32_t ms, rank0)
{
    client.setTimeout(ms);
    return client.connect(ip, port);
}

/** Close through the library's bounded stop(), waiting at most 1 ms for the peer's acknowledgements
 *  (ESP8266, Pico W; their stop() and abort() otherwise wait up to 300 ms). */
template <typename C>
auto quick_stop(C& client, rank2) -> decltype(client.stop(1u), void())
{
    client.stop(1u);
}

/** Close after setting the connection timeout to 0, so stop() checks the socket once and closes it
 *  (Ethernet 2.0.2: one status check, at most delay(1)). */
template <typename C>
auto quick_stop(C& client, rank1) -> decltype(client.setConnectionTimeout(0), void())
{
    client.setConnectionTimeout(0);
    client.stop();
}

/** Close through stop(), for a library whose stop() takes no bound. */
template <typename C>
void quick_stop(C& client, rank0)
{
    client.stop();
}

}

Connection::Connection()
    : status_(BM_CONN_CLOSED), started_ms_(0), timeout_ms_(0)
{
}

bool Connection::start(const uint8_t ip[4], uint16_t port, uint32_t timeout_ms)
{
    close();
    started_ms_ = millis();
    timeout_ms_ = timeout_ms;
    const IPAddress peer(ip[0], ip[1], ip[2], ip[3]);
    status_ = BM_CONN_PENDING;
    if (timed_connect(client_, peer, port, timeout_ms, rank2()) > 0 && client_.connected())
    {
        status_ = BM_CONN_CONNECTED;
        return true;
    }
    fail();
    return false;
}

int Connection::read(uint8_t* buf, size_t cap)
{
    if (status_ != BM_CONN_CONNECTED)
        return -1;
    const int available = client_.available();
    if (available > 0)
    {
        const size_t take = (size_t)available < cap ? (size_t)available : cap;
        if (take == 0)
            return 0;
        const int got = client_.read(buf, take);
        return got > 0 ? got : 0;
    }
    if (!client_.connected())
    {
        fail();
        return -1;
    }
    return 0;
}

SendResult Connection::send(const uint8_t* buf, size_t len)
{
    if (status_ != BM_CONN_CONNECTED)
        return BM_SEND_LOST;
#if defined(BM_NET_NINA)
    const size_t sent = client_.write(buf, len);
    if (sent == 0)
        return BM_SEND_NO_ROOM;
#else
    const bool metered = metered_client<bm_client_impl_t>::value;
    if (metered && !room_for(client_, len))
        return BM_SEND_NO_ROOM;
    const size_t sent = client_.write(buf, len);
    if (!metered && sent == 0)
        return BM_SEND_NO_ROOM;
#endif
    if (sent != len)
    {
        fail();
        return BM_SEND_LOST;
    }
    return BM_SEND_OK;
}

int32_t Connection::send_some(const uint8_t* buf, size_t len)
{
    if (status_ != BM_CONN_CONNECTED)
        return -1;
    if (len == 0)
        return 0;
#if defined(BM_NET_NINA)
    const size_t sent = client_.write(buf, len);
#else
    size_t take = len;
    if (metered_client<bm_client_impl_t>::value)
    {
        const int room = client_.availableForWrite();
        if (room <= 0)
        {
            if (client_.connected())
                return 0;
            fail();
            return -1;
        }
        if ((size_t)room < take)
            take = (size_t)room;
    }
    const size_t sent = client_.write(buf, take);
#endif
    if (sent > 0)
        return (int32_t)sent;
    if (client_.connected())
        return 0;
    fail();
    return -1;
}

void Connection::close()
{
    if (status_ == BM_CONN_PENDING || status_ == BM_CONN_CONNECTED)
    {
        quick_stop(client_, rank2());
        note_closed();
    }
    status_ = BM_CONN_CLOSED;
}

}

#endif

#endif // BM_NET_ENABLED
