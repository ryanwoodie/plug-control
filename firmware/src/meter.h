#pragma once
#include <stdint.h>
#include <math.h>

// One summary per existing history batch. Carry the last successful reading
// across boundaries so consecutive deltas include the interval between polls.
struct Meter {
  uint32_t first = 0, last = 0, polls = 0, failures = 0;
  uint32_t noPower = 0, noEnergy = 0, resets = 0, ampsOnly = 0, errors = 0;
  uint32_t previous = 0, maxGap = 0;
  int32_t startWh = -1, endWh = -1;

  void sample(uint32_t t, float watts, float wh, float amps, bool fault) {
    ++polls;
    if (previous && t > previous && t - previous > maxGap) maxGap = t - previous;
    previous = t;
    if (fault) ++errors;
    if (watts < 0) ++noPower;
    else if (watts <= 3 && amps >= 0.1f) ++ampsOnly;
    if (wh < 0) { ++noEnergy; return; }
    int32_t reading = lroundf(wh);
    if (!first) { first = t; startWh = reading; }
    if (reading < endWh) ++resets;
    last = t;
    endWh = reading;
  }

  void next() {
    Meter m;
    m.previous = previous;
    m.first = m.last = last;
    m.startWh = m.endWh = endWh;
    *this = m;
  }
};
