#ifndef BENCH_WATCHDOG_H
#define BENCH_WATCHDOG_H

#include <atomic>
#include <esp_attr.h>
#include <esp_task_wdt.h>
#include <stdint.h>

namespace spike {

std::atomic<uint32_t> g_twdt_triggers{0};

}

/** ESP-IDF task watchdog ISR hook: counts every time the task watchdog fires. */
extern "C" void IRAM_ATTR esp_task_wdt_isr_user_handler(void)
{
    spike::g_twdt_triggers.fetch_add(1, std::memory_order_relaxed);
}

#endif
