#ifndef SPSC_SLOTS_H
#define SPSC_SLOTS_H

#include <atomic>
#include <stddef.h>
#include <stdint.h>

namespace spike {

/** Fixed ring of N slots for exactly one producer task and one consumer task, lock-free: push() only from the
 *  producer, pop() only from the consumer. N is a power of two so the free-running indexes wrap cleanly. */
template <typename T, size_t N>
class SpscSlots
{
    static_assert(N > 0 && (N & (N - 1)) == 0, "SpscSlots needs a power-of-two slot count");

public:
    /** Copies `item` into a free slot; false when every slot is taken. Producer only. */
    bool push(const T& item)
    {
        const uint32_t head = head_.load(std::memory_order_relaxed);
        const uint32_t tail = tail_.load(std::memory_order_acquire);
        if (head - tail >= N)
            return false;
        items_[head % N] = item;
        head_.store(head + 1, std::memory_order_release);
        return true;
    }

    /** Moves the oldest item into `item`; false when the ring is empty. Consumer only. */
    bool pop(T& item)
    {
        const uint32_t tail = tail_.load(std::memory_order_relaxed);
        const uint32_t head = head_.load(std::memory_order_acquire);
        if (head == tail)
            return false;
        item = items_[tail % N];
        tail_.store(tail + 1, std::memory_order_release);
        return true;
    }

private:
    T items_[N];
    std::atomic<uint32_t> head_{0};
    std::atomic<uint32_t> tail_{0};
};

}

#endif
