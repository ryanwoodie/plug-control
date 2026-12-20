#pragma once
#include <stdint.h>
#include <vector>

// Packed little-endian records for the existing sealed batch. No separate
// MQTT publishes. An invalid temperature is distinct from freezing.
struct Checkpoint {
  uint16_t seconds;
  int16_t tenthsC;
  int32_t wh;
};
static_assert(sizeof(Checkpoint) == 8, "history wire format");
struct Checkpoints {
  std::vector<Checkpoint> points;
  uint32_t previous = 0;
  bool wasOn = false;
  void sample(uint32_t start, uint32_t now, bool on, int32_t wh, int16_t temp) {
    if (now < start || now - start > UINT16_MAX || points.size() >= 74) return;
    // Rate-limit changes too, so rapid relay rotations cannot fill the packet.
    if (previous && now >= previous && now - previous < (on != wasOn ? 60u : on ? 300u : 1800u)) return;
    if (on || wasOn || temp != INT16_MIN) {
      points.push_back({(uint16_t)(now - start), temp, wh});
      previous = now;
    }
    wasOn = on;
  }
};
