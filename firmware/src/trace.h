#pragma once
#include <stdint.h>
#include <vector>

// tr2 format. Each batch is self-contained. Times are actual controller
// receipt times in seconds, temperatures in tenths C. No interpolation.
struct TempTrace {
  std::vector<uint8_t> data;
  uint32_t last = 0;
  int16_t prev = 0;
  bool fast = false, pairable = false, repeating = false;

  void clear() {
    data.clear();
    fast = pairable = repeating = false;
  }

  void sample(uint32_t start, uint32_t now, int16_t temp, bool on) {
    if (now < start || now - start > UINT16_MAX || (last && now <= last)) return;
    uint32_t dt = now - last;
    if (!on && last && dt < 300) return;
    fast |= on;
    int delta = temp - prev;
    bool pair = pairable, run = repeating;
    pairable = repeating = false;
    if (!data.empty() && dt == 2 && delta == 0 && run && data.back() < 191) {
      ++data.back();  // 128..191 = 1..64 identical readings at two-second intervals
      repeating = true;
    } else if (!data.empty() && dt == 2 && delta >= -5 && delta <= 5 && pair) {
      // Replace the preceding single with two base-11 deltas.
      data.back() = (int(data.back()) - 216 + 5) * 11 + delta + 5;
    } else if (!data.empty() && dt == 2 && delta == 0) {
      data.push_back(128);
      repeating = true;
    } else if (!data.empty() && dt <= 3 && delta >= -8 && delta <= 7) {
      data.push_back(192 + (dt - 1) * 16 + delta + 8);
      pairable = dt == 2 && delta >= -5 && delta <= 5;
    } else if (!data.empty() && dt >= 300 && dt <= 303 && delta >= -128 && delta <= 127) {
      data.push_back(241 + dt - 300);
      data.push_back(uint8_t(delta));
    } else {
      uint16_t offset = now - start;
      data.insert(data.end(), {240, uint8_t(offset), uint8_t(offset >> 8), uint8_t(temp), uint8_t(uint16_t(temp) >> 8)});
    }
    last = now;
    prev = temp;
  }
};
