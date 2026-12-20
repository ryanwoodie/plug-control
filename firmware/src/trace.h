#pragma once
#include <stdint.h>
#include <vector>

// One byte for a normal sample: seconds since last reading in high
// nibble, temperature change in tenths + 8 in low nibble. 0xf0 escapes
// to a little-endian batch offset and signed absolute temperature.
struct TempTrace {
  std::vector<uint8_t> data;
  uint32_t last = 0;
  int16_t prev = 0;
  void add(uint32_t start, uint32_t now, int16_t temp) {
    if (now < start || now - start > UINT16_MAX || (!data.empty() && now <= last)) return;
    int delta = temp - prev;
    if (!data.empty() && now - last < 15 && delta >= -8 && delta <= 7) {
      data.push_back(((now - last) << 4) | (delta + 8));
    } else {
      uint16_t dt = now - start;
      data.insert(data.end(), {0xf0, uint8_t(dt), uint8_t(dt >> 8), uint8_t(temp), uint8_t(uint16_t(temp) >> 8)});
    }
    last = now;
    prev = temp;
  }
};
