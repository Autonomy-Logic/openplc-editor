#include <Arduino.h>
#include <WiFi.h>
#include <esp_heap_caps.h>
#include <esp_ota_ops.h>
#include <stdio.h>
#include <string.h>

#include "bench_secrets.h"
#include "bench_watchdog.h"
#include "tls_worker.h"

constexpr uint32_t kTaskPeriodUs = 10000;
constexpr uint32_t kScanWorkUs = 1000;
constexpr uint32_t kReenableMs = 5000;
constexpr uint32_t kHandshakeTarget = 100;
constexpr uint32_t kReconnectionTarget = 100;
constexpr uint32_t kMaxAttempts = 200;
constexpr uint32_t kProgressEvery = 10;
constexpr size_t kReserveBytes = 32 * 1024;
constexpr uint32_t kWifiTimeoutMs = 30000;

#if defined(MBEDTLS_HAVE_TIME_DATE)
constexpr bool kHaveTimeDate = true;
#else
constexpr bool kHaveTimeDate = false;
#endif
#if defined(MBEDTLS_PLATFORM_MEMORY)
constexpr bool kPlatformMemory = true;
#else
constexpr bool kPlatformMemory = false;
#endif
#if defined(MBEDTLS_THREADING_C)
constexpr bool kThreading = true;
#else
constexpr bool kThreading = false;
#endif
#if defined(CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU0)
constexpr bool kWdtWatchesIdle0 = true;
#else
constexpr bool kWdtWatchesIdle0 = false;
#endif

static const char kCaPem[] = BENCH_CA_PEM;

/** Where the bench run is: waiting for the worker, probing, running the workload, closing, finished or stopped. */
enum class Phase : uint8_t
{
    Starting,
    Probing,
    Running,
    Draining,
    Done,
    Halted
};

/** The loop task's view of one TLS link: up, a connect or a disconnect in flight, and whether it was ever up. */
struct LinkState
{
    bool up;
    bool connecting;
    bool disconnecting;
    bool ever_up;
};

/** Timing of the simulated 10 ms PLC task, measured with micros(). */
struct PlcTiming
{
    uint32_t next_start;
    uint32_t last_start;
    uint32_t starts;
    uint32_t overruns;
    uint32_t max_interval_us;
    uint32_t max_interval_handshake_us;
    bool handshake_at_last_start;
};

/** The G1 figures gathered over the run. */
struct Figures
{
    uint32_t handshakes_ok;
    uint32_t handshakes_failed;
    uint32_t reconnections;
    uint32_t attempts;
    uint32_t handshake_us[kMaxAttempts];
    uint32_t timed;
    uint32_t heap_at_10;
    uint32_t heap_at_100;
    spike::Result probe;
    bool refused;
    spike::Result refusal;
    const char* version;
    const char* suite;
    int loop_core;
    int tcpip_priority;
    int wifi_priority;
};

static Phase g_phase = Phase::Starting;
static LinkState g_links[spike::kConnections];
static PlcTiming g_plc;
static Figures g_figures;
static uint8_t* g_reserve = nullptr;
static uint32_t g_last_turn_ms = 0;
static uint8_t g_turn = 0;

/** Parses a strict dotted-quad IPv4 address into network-order bytes. */
static bool parse_ipv4(const char* text, uint8_t out[4])
{
    if (strspn(text, "0123456789.") != strlen(text))
        return false;
    unsigned parts[4];
    char trailing = 0;
    if (sscanf(text, "%3u.%3u.%3u.%3u%c", &parts[0], &parts[1], &parts[2], &parts[3], &trailing) != 4)
        return false;
    for (int i = 0; i < 4; i++)
    {
        if (parts[i] > 255)
            return false;
        out[i] = static_cast<uint8_t>(parts[i]);
    }
    return true;
}

/** Parses `YYYY-MM-DDTHH:MM:SSZ` (UTC) into an mbedTLS time. */
static bool parse_build_time(const char* text, mbedtls_x509_time& out)
{
    char trailing = 0;
    const int read = sscanf(text, "%4d-%2d-%2dT%2d:%2d:%2dZ%c", &out.year, &out.mon, &out.day, &out.hour, &out.min,
                            &out.sec, &trailing);
    return read == 6 && strlen(text) == 20 && out.year >= 2000 && out.mon >= 1 && out.mon <= 12 && out.day >= 1 &&
           out.day <= 31 && out.hour <= 23 && out.min <= 59 && out.sec <= 59;
}

/** The FreeRTOS priority of the task named `name`, or -1 when there is no such task. */
static int task_priority(const char* name)
{
    const TaskHandle_t task = xTaskGetHandle(name);
    return task == nullptr ? -1 : static_cast<int>(uxTaskPriorityGet(task));
}

/** Stops the bench run with a reason; the loop then only idles. */
static void halt(const char* reason)
{
    Serial.printf("HALT: %s\n", reason);
    g_phase = Phase::Halted;
}

/** Name of a worker stage, for the log. */
static const char* stage_name(spike::Stage stage)
{
    switch (stage)
    {
    case spike::Stage::None:
        return "none";
    case spike::Stage::Drbg:
        return "drbg-seed";
    case spike::Stage::CaParse:
        return "ca-parse";
    case spike::Stage::CaCount:
        return "ca-not-exactly-one";
    case spike::Stage::Config:
        return "config";
    case spike::Stage::Tcp:
        return "tcp-connect";
    case spike::Stage::Session:
        return "session-setup";
    case spike::Stage::Handshake:
        return "handshake";
    case spike::Stage::Timeout:
        return "handshake-timeout";
    }
    return "unknown";
}

/** Prints a failed probe, connect or setup with its stage, mbedTLS code and verify flags. */
static void print_failure(const char* what, const spike::Result& result)
{
    Serial.printf("%s: stage %s, mbedTLS -0x%04x, verify flags 0x%08x\n", what, stage_name(result.stage),
                  static_cast<unsigned>(-result.code), static_cast<unsigned>(result.verify_flags));
}

/** Whether a TLS handshake is in flight on the worker. */
static bool handshake_in_flight()
{
    if (g_phase == Phase::Probing)
        return true;
    for (const LinkState& link : g_links)
    {
        if (link.connecting)
            return true;
    }
    return false;
}

/** Runs the simulated 10 ms PLC task when it is due: records the interval since the last start and the overruns
 *  (a start more than one period late), then busy-works kScanWorkUs as the scan. */
static void run_plc_task()
{
    const uint32_t now = micros();
    if (static_cast<int32_t>(now - g_plc.next_start) < 0)
        return;
    const bool handshake = handshake_in_flight();
    if (g_plc.starts > 0)
    {
        const uint32_t interval = now - g_plc.last_start;
        if (interval > g_plc.max_interval_us)
            g_plc.max_interval_us = interval;
        if ((handshake || g_plc.handshake_at_last_start) && interval > g_plc.max_interval_handshake_us)
            g_plc.max_interval_handshake_us = interval;
    }
    if (now - g_plc.next_start > kTaskPeriodUs)
    {
        g_plc.overruns++;
        g_plc.next_start = now + kTaskPeriodUs;
    }
    else
    {
        g_plc.next_start += kTaskPeriodUs;
    }
    g_plc.last_start = now;
    g_plc.handshake_at_last_start = handshake;
    g_plc.starts++;
    while (micros() - now < kScanWorkUs)
    {
    }
}

/** Asks the worker to connect `link`, within the attempt budget. */
static void request_connect(uint8_t link)
{
    if (g_figures.attempts >= kMaxAttempts)
        return;
    if (!spike::post_job(spike::JobKind::Connect, link))
    {
        halt("the job slots are full");
        return;
    }
    g_figures.attempts++;
    g_links[link].connecting = true;
}

/** Asks the worker to disconnect `link`. */
static void request_disconnect(uint8_t link)
{
    if (!spike::post_job(spike::JobKind::Disconnect, link))
    {
        halt("the job slots are full");
        return;
    }
    g_links[link].disconnecting = true;
}

/** Whether the run has its 100 handshakes and 100 reconnections, or has used its attempt budget. */
static bool targets_met()
{
    const bool reached = g_figures.handshakes_ok >= kHandshakeTarget && g_figures.reconnections >= kReconnectionTarget;
    return reached || g_figures.attempts >= kMaxAttempts;
}

/** Closes every link that is up and idle, and moves the run to Draining. */
static void begin_draining()
{
    g_phase = Phase::Draining;
    for (uint8_t i = 0; i < spike::kConnections; i++)
    {
        if (g_links[i].up && !g_links[i].connecting && !g_links[i].disconnecting)
            request_disconnect(i);
    }
}

/** Whether every link is down with nothing in flight. */
static bool all_links_idle()
{
    for (const LinkState& link : g_links)
    {
        if (link.up || link.connecting || link.disconnecting)
            return false;
    }
    return true;
}

/** Median and maximum handshake time, in ms. */
static void handshake_times_ms(uint32_t& median_ms, uint32_t& max_ms)
{
    static uint32_t sorted[kMaxAttempts];
    const uint32_t count = g_figures.timed;
    memcpy(sorted, g_figures.handshake_us, count * sizeof(uint32_t));
    for (uint32_t i = 1; i < count; i++)
    {
        const uint32_t value = sorted[i];
        uint32_t j = i;
        for (; j > 0 && sorted[j - 1] > value; j--)
            sorted[j] = sorted[j - 1];
        sorted[j] = value;
    }
    if (count == 0)
    {
        median_ms = 0;
        max_ms = 0;
        return;
    }
    const uint32_t median_us = count % 2 == 1 ? sorted[count / 2] : (sorted[count / 2 - 1] + sorted[count / 2]) / 2;
    median_ms = (median_us + 500) / 1000;
    max_ms = (sorted[count - 1] + 500) / 1000;
}

/** Prints the IP SAN line of the stock-mbedTLS probe. */
static void print_probe_line(const char* prefix)
{
    const spike::Result& probe = g_figures.probe;
    Serial.printf("%s | IP SAN matching in stock mbedTLS (server-ok accepted, server-cn-only refused) | "
                  "served certificate %s with mbedtls_ssl_set_hostname(\"%s\") (stage %s, mbedTLS -0x%04x, verify "
                  "flags 0x%08x)\n",
                  prefix, probe.code == 0 && probe.stage == spike::Stage::None ? "accepted" : "refused",
                  BENCH_BROKER_IP, stage_name(probe.stage), static_cast<unsigned>(-probe.code),
                  static_cast<unsigned>(probe.verify_flags));
}

/** Prints one final line per G1 figure. */
static void print_figures()
{
    uint32_t median_ms = 0;
    uint32_t max_ms = 0;
    handshake_times_ms(median_ms, max_ms);
    const esp_partition_t* const partition = esp_ota_get_running_partition();
    const uint32_t sketch_bytes = ESP.getSketchSize();
    const uint32_t partition_bytes = partition == nullptr ? 0 : partition->size;
    const int32_t drift = static_cast<int32_t>(g_figures.heap_at_100) - static_cast<int32_t>(g_figures.heap_at_10);
    const uint32_t twdt = spike::g_twdt_triggers.load();

    Serial.printf("\n=== G1 figures ===\n");
    if (g_figures.refused)
        print_failure("SEC08 callback refused the served certificate", g_figures.refusal);
    Serial.printf("G1 | Handshakes completed in the core-0 worker / failed | %u / %u (attempts %u)\n",
                  static_cast<unsigned>(g_figures.handshakes_ok), static_cast<unsigned>(g_figures.handshakes_failed),
                  static_cast<unsigned>(g_figures.attempts));
    Serial.printf("G1 | Handshake steps seen on the loop task | %u (RNG draws outside the owning task: %u)\n",
                  static_cast<unsigned>(spike::g_tls_calls_on_loop.load()),
                  static_cast<unsigned>(spike::g_rng_draws_off_owner.load()));
    Serial.printf("G1 | Loop's longest interval between 10 ms task starts during handshakes | %u us (whole run %u "
                  "us, scan %u us)\n",
                  static_cast<unsigned>(g_plc.max_interval_handshake_us), static_cast<unsigned>(g_plc.max_interval_us),
                  static_cast<unsigned>(kScanWorkUs));
    Serial.printf("G1 | Scan overruns of the 10 ms task | %u (of %u starts)\n", static_cast<unsigned>(g_plc.overruns),
                  static_cast<unsigned>(g_plc.starts));
    Serial.printf("G1 | Handshake time (median, max) | %u ms, %u ms (%s, %s)\n", static_cast<unsigned>(median_ms),
                  static_cast<unsigned>(max_ms), g_figures.version == nullptr ? "-" : g_figures.version,
                  g_figures.suite == nullptr ? "-" : g_figures.suite);
    Serial.printf("G1 | Minimum free heap over %u reconnections, two TLS clients, Wi-Fi up, 32 KB reservation, worker "
                  "stack included | %u bytes\n",
                  static_cast<unsigned>(g_figures.reconnections), static_cast<unsigned>(ESP.getMinFreeHeap()));
    Serial.printf("G1 | Free heap at reconnection 10 and at 100 (drift) | %u, %u (%d) bytes\n",
                  static_cast<unsigned>(g_figures.heap_at_10), static_cast<unsigned>(g_figures.heap_at_100),
                  static_cast<int>(drift));
    Serial.printf("G1 | Worker stack size, high-water mark and priority; lwIP and Wi-Fi task priorities | %u bytes, "
                  "%u bytes, %u; tiT %d, wifi %d\n",
                  static_cast<unsigned>(spike::kWorkerStackBytes),
                  static_cast<unsigned>(uxTaskGetStackHighWaterMark(spike::g_worker_task)),
                  static_cast<unsigned>(spike::kWorkerPriority), g_figures.tcpip_priority, g_figures.wifi_priority);
    Serial.printf("G1 | Loop-task core; CONFIG_FREERTOS_HZ; MBEDTLS_THREADING_C | %d; %d; %s\n", g_figures.loop_core,
                  static_cast<int>(CONFIG_FREERTOS_HZ), kThreading ? "defined" : "not defined");
    Serial.printf("G1 | Task watchdog triggered on core 0 | %s (%u triggers; IDLE0 watched: %s)\n",
                  twdt > 0 ? "yes" : "no", static_cast<unsigned>(twdt), kWdtWatchesIdle0 ? "yes" : "no");
    Serial.printf("G1 | Sketch RAM, flash and fit in the ESP32-WROOM default partition | flash %u of %u bytes, fit "
                  "%s; RAM: see the arduino-cli compile output\n",
                  static_cast<unsigned>(sketch_bytes), static_cast<unsigned>(partition_bytes),
                  partition_bytes > 0 && sketch_bytes <= partition_bytes ? "yes" : "no");
    print_probe_line("G1");
    Serial.printf("G1 | mbedTLS version; MBEDTLS_HAVE_TIME_DATE; MBEDTLS_PLATFORM_MEMORY | %s; %s; %s\n",
                  MBEDTLS_VERSION_STRING_FULL, kHaveTimeDate ? "defined" : "not defined",
                  kPlatformMemory ? "defined" : "not defined");
    Serial.printf("G1 | Loop-task stack high-water mark | %u bytes\n",
                  static_cast<unsigned>(uxTaskGetStackHighWaterMark(nullptr)));
}

/** Records a completed handshake on `link`, counting it as a reconnection when the link was up before. */
static void on_connected(const spike::Result& result)
{
    LinkState& link = g_links[result.link];
    link.connecting = false;
    link.up = true;
    g_figures.handshakes_ok++;
    if (g_figures.timed < kMaxAttempts)
        g_figures.handshake_us[g_figures.timed++] = result.handshake_us;
    if (g_figures.version == nullptr)
    {
        g_figures.version = result.version;
        g_figures.suite = result.suite;
    }
    if (link.ever_up)
    {
        g_figures.reconnections++;
        if (g_figures.reconnections == 10)
            g_figures.heap_at_10 = ESP.getFreeHeap();
        if (g_figures.reconnections == kReconnectionTarget)
            g_figures.heap_at_100 = ESP.getFreeHeap();
        if (g_figures.reconnections % kProgressEvery == 0)
            Serial.printf("reconnections %u, handshakes %u ok / %u failed, free heap %u\n",
                          static_cast<unsigned>(g_figures.reconnections),
                          static_cast<unsigned>(g_figures.handshakes_ok),
                          static_cast<unsigned>(g_figures.handshakes_failed), static_cast<unsigned>(ESP.getFreeHeap()));
    }
    link.ever_up = true;
    if (g_phase == Phase::Draining)
        request_disconnect(result.link);
}

/** Records a failed connect; a verification failure before any handshake completed stops the run. */
static void on_connect_failed(const spike::Result& result)
{
    g_links[result.link].connecting = false;
    g_figures.handshakes_failed++;
    print_failure("connect failed", result);
    const bool verify_failed =
        result.stage == spike::Stage::Handshake && result.code == MBEDTLS_ERR_X509_CERT_VERIFY_FAILED;
    if (verify_failed && g_figures.handshakes_ok == 0 && !g_figures.refused && g_phase == Phase::Running)
    {
        g_figures.refused = true;
        g_figures.refusal = result;
        begin_draining();
    }
}

/** Takes one worker result and moves the run on. */
static void handle_result(const spike::Result& result)
{
    switch (result.kind)
    {
    case spike::ResultKind::Ready:
        if (!spike::post_job(spike::JobKind::Probe, 0))
        {
            halt("the job slots are full");
            return;
        }
        g_phase = Phase::Probing;
        break;
    case spike::ResultKind::SetupFailed:
        print_failure("worker setup failed", result);
        halt("the worker could not set up mbedTLS (check BENCH_CA_PEM)");
        return;
    case spike::ResultKind::Probed:
        g_figures.probe = result;
        print_probe_line("probe");
        if (result.stage == spike::Stage::Tcp)
        {
            halt("the broker's TLS port does not answer");
            return;
        }
        g_phase = Phase::Running;
        g_last_turn_ms = millis();
        request_connect(0);
        request_connect(1);
        break;
    case spike::ResultKind::Connected:
        on_connected(result);
        break;
    case spike::ResultKind::ConnectFailed:
        on_connect_failed(result);
        break;
    case spike::ResultKind::Disconnected:
        g_links[result.link].up = false;
        g_links[result.link].disconnecting = false;
        if (g_phase == Phase::Running && !targets_met())
            request_connect(result.link);
        break;
    }
    if (g_phase == Phase::Running && targets_met())
        begin_draining();
    if (g_phase == Phase::Draining && all_links_idle())
    {
        g_phase = Phase::Done;
        print_figures();
    }
}

/** Every kReenableMs, takes the next link in turn: an idle link that is up is dropped and re-enabled, one that is
 *  down is re-enabled. */
static void schedule_turn()
{
    if (millis() - g_last_turn_ms < kReenableMs)
        return;
    g_last_turn_ms += kReenableMs;
    const uint8_t link = g_turn;
    g_turn = static_cast<uint8_t>((g_turn + 1) % spike::kConnections);
    if (g_links[link].connecting || g_links[link].disconnecting)
        return;
    if (g_links[link].up)
        request_disconnect(link);
    else
        request_connect(link);
}

/** Reads the bench settings from bench_secrets.h; false, with the reason printed, when one is still a placeholder. */
static bool load_settings()
{
    if (!parse_ipv4(BENCH_BROKER_IP, spike::g_settings.broker_ip))
    {
        Serial.printf("BENCH_BROKER_IP is not an IPv4 address\n");
        return false;
    }
    if (!parse_build_time(BENCH_BUILD_TIME_UTC, spike::g_settings.build_time))
    {
        Serial.printf("BENCH_BUILD_TIME_UTC is not YYYY-MM-DDTHH:MM:SSZ\n");
        return false;
    }
    spike::g_settings.broker_ip_text = BENCH_BROKER_IP;
    spike::g_settings.ca_pem = kCaPem;
    spike::g_settings.ca_pem_size = sizeof(kCaPem);
    return true;
}

/** Joins the bench Wi-Fi network as a station with power save off; false after kWifiTimeoutMs. */
static bool join_wifi()
{
    WiFi.mode(WIFI_STA);
    WiFi.setSleep(false);
    WiFi.begin(BENCH_WIFI_SSID, BENCH_WIFI_PASSWORD);
    const uint32_t started = millis();
    while (WiFi.status() != WL_CONNECTED)
    {
        if (millis() - started >= kWifiTimeoutMs)
            return false;
        delay(100);
    }
    Serial.printf("Wi-Fi joined, address %s\n", WiFi.localIP().toString().c_str());
    return true;
}

/** Prints the start facts: mbedTLS build options, the tick rate, the loop core and the task priorities. */
static void print_start_facts()
{
    Serial.printf("\n=== MQTT TLS bench spike ===\n");
    Serial.printf("mbedTLS %s; MBEDTLS_HAVE_TIME_DATE %s; MBEDTLS_PLATFORM_MEMORY %s; MBEDTLS_THREADING_C %s\n",
                  MBEDTLS_VERSION_STRING_FULL, kHaveTimeDate ? "defined" : "not defined",
                  kPlatformMemory ? "defined" : "not defined", kThreading ? "defined" : "not defined");
    Serial.printf("CONFIG_FREERTOS_HZ %d; loop task on core %d\n", static_cast<int>(CONFIG_FREERTOS_HZ),
                  g_figures.loop_core);
    Serial.printf("broker %s:%u; build time %s; task watchdog watches IDLE0: %s\n", BENCH_BROKER_IP,
                  static_cast<unsigned>(spike::kTlsPort), BENCH_BUILD_TIME_UTC, kWdtWatchesIdle0 ? "yes" : "no");
}

void setup()
{
    Serial.setTxBufferSize(4096);
    Serial.begin(115200);
    spike::g_loop_task = xTaskGetCurrentTaskHandle();
    g_figures.loop_core = xPortGetCoreID();
#if CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU1
    disableCore1WDT();
#endif
    print_start_facts();
    if (!load_settings())
    {
        halt("fill in bench_secrets.h");
        return;
    }
    if (!join_wifi())
    {
        halt("Wi-Fi did not connect");
        return;
    }
    g_figures.tcpip_priority = task_priority("tiT");
    g_figures.wifi_priority = task_priority("wifi");
    Serial.printf("priorities: lwIP tcpip (tiT) %d, Wi-Fi (wifi) %d, TLS worker %u on core %d, %u-byte stack\n",
                  g_figures.tcpip_priority, g_figures.wifi_priority, static_cast<unsigned>(spike::kWorkerPriority),
                  static_cast<int>(spike::kWorkerCore), static_cast<unsigned>(spike::kWorkerStackBytes));
    const int worker_priority = static_cast<int>(spike::kWorkerPriority);
    if (g_figures.tcpip_priority <= worker_priority || g_figures.wifi_priority <= worker_priority)
    {
        halt("the worker priority is not below the lwIP and Wi-Fi tasks (or a task was not found)");
        return;
    }
    g_reserve = static_cast<uint8_t*>(heap_caps_malloc(kReserveBytes, MALLOC_CAP_8BIT));
    if (g_reserve == nullptr)
    {
        halt("the 32 KB reservation failed");
        return;
    }
    memset(g_reserve, 0xA5, kReserveBytes);
    Serial.printf("reserved %u bytes; free heap %u\n", static_cast<unsigned>(kReserveBytes),
                  static_cast<unsigned>(ESP.getFreeHeap()));
    if (!spike::start_worker())
    {
        halt("the worker task could not be created");
        return;
    }
    g_plc.next_start = micros();
}

void loop()
{
    if (g_phase == Phase::Done || g_phase == Phase::Halted)
    {
        delay(1000);
        return;
    }
    run_plc_task();
    spike::Result result;
    while (g_phase != Phase::Halted && spike::g_results.pop(result))
        handle_result(result);
    if (g_phase == Phase::Running)
        schedule_turn();
}
