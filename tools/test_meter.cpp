#include "meter.h"
#include "trace.h"
#include "checkpoints.h"
#include <cassert>

int main() {
  TempTrace trace;
  trace.sample(100, 100, -125, true);
  trace.sample(100, 102, -124, true);
  trace.sample(100, 104, -125, true);
  trace.sample(100, 106, -125, true);
  trace.sample(100, 108, -125, true);
  trace.sample(100, 109, -124, true);
  trace.sample(100, 110, -124, false);
  trace.sample(100, 409, -132, false);
  assert((trace.data == std::vector<uint8_t>{240, 0, 0, 131, 255, 70, 129, 201, 241, 248}));
  trace.clear();
  trace.sample(410, 411, 250, true);
  assert(trace.data.front() == 240 && trace.data.size() == 5);
  trace.clear();
  for (int t = 413; t < 543; t += 2) trace.sample(411, t, 250, true);
  assert(trace.data.size() == 6 && trace.data.back() == 191);
  trace.sample(411, 543, 250, true);
  assert(trace.data.back() == 128);
  trace.clear();
  trace.sample(544, 545, 250, false);
  assert(trace.data.empty() && !trace.fast);

  Meter m;
  m.sample(10, 0, 3690, 0, false);
  m.sample(12, -1, -1, 0, false);
  m.sample(20, 0, 3931, 1.1, true);
  assert(m.endWh - m.startWh == 241 && m.polls == 3 && m.maxGap == 8);
  assert(m.noPower == 1 && m.noEnergy == 1 && m.ampsOnly == 1 && m.errors == 1);
  m.next();
  assert(!m.polls && !m.noPower && m.first == 20 && m.startWh == 3931);
  m.sample(30, 152, 3932, 1.2, false);
  assert(m.endWh - m.startWh == 1 && m.maxGap == 10);
  m.sample(32, 0, 0, 0, false);
  assert(m.resets == 1);

  Checkpoints c;
  for (int t = 100; t < 3700; t += 2) c.sample(100, t, true, 3931, -125);
  assert(c.points.size() == 12 && c.points[1].seconds == 300);
  assert(c.points[0].tenthsC == -125);
  c.points.clear();
  c.sample(3700, 3700, false, 4000, INT16_MIN);
  assert(c.points.size() == 1 && c.points[0].tenthsC == INT16_MIN);
  c.sample(3700, 4000, false, 4000, 50);
  assert(c.points.size() == 1);
  c.sample(3700, 5500, false, 4000, 50);
  assert(c.points.size() == 2);
}
