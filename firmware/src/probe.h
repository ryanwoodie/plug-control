#pragma once
#include <stdint.h>

// Local UDP on the private plug AP. Device ID identifies the probe, not a key.
constexpr uint16_t PROBE_PORT = 41827;
struct __attribute__((packed)) ProbeReading {
  uint64_t id;
  int16_t tenthsC;
};
