#include "history.h"
#include <ArduinoJson.h>
#include <mbedtls/base64.h>
#include <deque>
#include "crypto.h"
#include "link.h"
#include "secrets.h"
#include "histlog.h"
#include "meter.h"
#include "shelly.h"
#include "checkpoints.h"
#include "trace.h"
static void recordProbe(uint32_t now, int16_t temp);
#if __has_include("probe_config.h")
#include "probe_config.h"
#include "probe.h"
#include <WiFiUdp.h>
static WiFiUDP probe;
static uint32_t receivedMs;
static int16_t temperature = INT16_MIN;

void probeBegin() { probe.begin(PROBE_PORT); }
static void readProbe() {
  int len = probe.parsePacket();
  if (!len) return;
  ProbeReading r;
  if (len == sizeof(r) && probe.remoteIP()[0] == 192 && probe.remoteIP()[1] == 168 &&
      probe.remoteIP()[2] == 4 && probe.read((uint8_t *)&r, sizeof(r)) == sizeof(r) &&
      r.id == PROBE_ID && r.tenthsC >= -550 && r.tenthsC <= 1250) {
    temperature = r.tenthsC;
    receivedMs = millis();
    recordProbe(time(nullptr), temperature);
  }
  probe.flush();
}
#else
void probeBegin() {}
#endif

static const uint32_t BATCH_S = 3600;       // send a batch with changes about hourly
static const uint32_t QUIET_BATCH_S = 6 * 3600;  // ...and an empty one this often
static const uint32_t MIN_BATCH_S = 60;     // seq numbers rely on this (see histBegin)
static const size_t BATCH_MAX_BYTES = 600;  // keeps the sealed message well under 2048
static const size_t BACKLOG_BYTES = 48 * 1024;  // kept for resends, oldest dropped first
static const int RESENDS_PER_DAY = 40;

struct Sent {
  uint8_t owner;
  uint32_t seq;
  std::vector<uint8_t> data;
  bool pending;  // not yet handed to the link
};

static Preferences *prefs;
static HistLog logs[PLUG_COUNT];
static Checkpoints checks[PLUG_COUNT];
static TempTrace traces[PLUG_COUNT];
static Meter meters[PLUG_COUNT];
static bool started[PLUG_COUNT];
static uint32_t seq[OWNER_COUNT], lastReq[OWNER_COUNT];
static std::deque<Sent> backlog;
static size_t backlogBytes = 0;
static int resendsToday = 0, resendDay = -1;

static bool clockOk() { return time(nullptr) > 1700000000; }
static String base(uint8_t o) { return "plugctl/" + String(OWNERS[o].tid) + "/"; }

// Short, non-retained viewing sessions, separate from commands and the
// archived batches. Each owner can watch one of their Shellys at a time.
struct Watch {
  int plug = -1;
  uint32_t since = 0, next = 0, stamp = 0, baseTime = 0;
  String id;
  JsonDocument samples;

  void add(int i, uint32_t t, int value, int relay = -1) {
    if (i != plug || samples.size() >= 20) return;
    if (!samples.size()) baseTime = t;
    if (!samples.size()) samples.to<JsonArray>();
    JsonArray row = samples.as<JsonArray>().add<JsonArray>();
    row.add(int32_t(t - baseTime));
    row.add(value);
    if (relay >= 0) row.add(relay);
  }
};
static Watch watches[OWNER_COUNT];

void histWatch(uint8_t owner, const char *mac, const char *id, uint32_t stamp, bool stop) {
  Watch &w = watches[owner];
  if (!clockOk() || strlen(id) != 8 || labs(long(time(nullptr) - stamp)) > 60 || stamp < w.stamp) return;
  if (stop) {
    if (w.id == id) w.plug = -1;
    return;
  }
  if (stamp == w.stamp || linkInfo().saving) return;
  for (int i = 0; i < PLUG_COUNT; i++) {
    if (PLUGS[i].owner != owner || PLUGS[i].type != 's' || strcmp(PLUGS[i].mac, mac)) continue;
    w.stamp = stamp;
    w.plug = i;
    w.id = id;
    w.since = millis();
    w.next = w.since + 4000;
    w.samples.clear();
  }
}

static void streamWatch(uint8_t owner) {
  Watch &w = watches[owner];
  if (w.plug < 0) return;
  LinkInfo li = linkInfo();
  if (li.saving || li.capped || millis() - w.since >= 300000) {
    w.plug = -1;
    w.samples.clear();
    return;
  }
  if (int32_t(millis() - w.next) < 0) return;
  w.next = millis() + 10000;
  if (li.online && w.samples.size()) {
    String json, topic = base(owner) + "l";
    JsonDocument packet;
    packet["id"] = w.id;
    packet["t"] = w.baseTime;
    packet["r"] = w.samples;
    serializeJson(packet, json);
    std::vector<uint8_t> sealed;
    if (sealMsg(OWNERS[owner].key, topic, json, sealed)) {
      linkPublish(topic, std::move(sealed), false);
      linkCount(U_HIST);
    }
  }
  w.samples.clear();
}

static void recordProbe(uint32_t now, int16_t temp) {
#ifdef PROBE_PLUG
  for (int i = 0; i < PLUG_COUNT; i++) {
    if (strcmp(PLUGS[i].mac, PROBE_PLUG)) continue;
    watches[PLUGS[i].owner].add(i, now, temp);
    if (started[i]) traces[i].sample(logs[i].t0, now, temp, logs[i].cur.on);
  }
#endif
}

void histBegin(Preferences *p) {
  prefs = p;
  for (uint8_t o = 0; o < OWNER_COUNT; o++) {
    seq[o] = prefs->getUInt(("hq" + String(o)).c_str(), 0);
    lastReq[o] = prefs->getUInt(("hr" + String(o)).c_str(), 0);
  }
}

std::vector<String> histTopics() {
  std::vector<String> t;
  for (uint8_t o = 0; o < OWNER_COUNT; o++) t.push_back(base(o) + "hr");
  return t;
}

void histSample(int i, bool ok, bool on, float watts) {
  if (!clockOk()) return;
  uint32_t now = time(nullptr);
  if (!started[i]) {
    logs[i].begin(now);
    started[i] = true;
  }
  logs[i].sample(now, ok, on, watts);
}

int16_t probeTemperature(const char *mac) {
#ifdef PROBE_PLUG
  if (millis() - receivedMs > 30000) temperature = INT16_MIN;
  if (!strcmp(mac, PROBE_PLUG)) return temperature;
#endif
  return INT16_MIN;
}

void histMeter(int i, const ShellyStatus &st) {
  if (!clockOk() || !started[i]) return;
  uint32_t now = time(nullptr);
  watches[PLUGS[i].owner].add(i, now, st.watts < 0 ? -1 : lroundf(st.watts), st.on);
  meters[i].sample(now, st.watts, st.wh, st.amps, st.fault);
  int16_t temp = probeTemperature(PLUGS[i].mac);
  checks[i].sample(logs[i].t0, now, st.on, st.wh < 0 ? -1 : meters[i].endWh, temp);
}

void histMeterFailure(int i) {
  if (started[i]) ++meters[i].failures;
}

static void dropOld() {
  while (backlogBytes > BACKLOG_BYTES && !backlog.empty()) {
    backlogBytes -= backlog.front().data.size();
    backlog.pop_front();
  }
}

// Number, seal and queue one batch for owner o (sets d["q"]).
static void queueSealed(uint8_t o, JsonDocument &d) {
  if (!seq[o]) seq[o] = time(nullptr) / 60;  // fresh (or reset) board: start above any earlier seq
  uint32_t q = ++seq[o];
  prefs->putUInt(("hq" + String(o)).c_str(), seq[o]);
  d["q"] = q;
  String json;
  serializeJson(d, json);
  std::vector<uint8_t> sealed;
  if (sealMsg(OWNERS[o].key, base(o) + "h/" + q, json, sealed)) {
    backlogBytes += sealed.size();
    backlog.push_back({o, q, std::move(sealed), true});
    dropOld();
  }
}

static void sendBatch(int i, uint32_t now) {
  uint8_t o = PLUGS[i].owner;
  HistLog &l = logs[i];
  size_t n = 0;
  mbedtls_base64_encode(nullptr, 0, &n, l.buf.data(), l.buf.size());
  std::vector<uint8_t> b64(n + 1, 0);
  mbedtls_base64_encode(b64.data(), b64.size(), &n, l.buf.data(), l.buf.size());

  JsonDocument d;
  d["p"] = PLUGS[i].mac;
  d["a"] = l.t0;
  d["b"] = now;
  JsonArray s = d["s"].to<JsonArray>();
  s.add(l.start.ok ? 1 : 0);
  s.add(l.start.on ? 1 : 0);
  s.add(l.start.w);
  d["e"] = (const char *)b64.data();
  if (PLUGS[i].type == 's') {
    Meter &m = meters[i];
    JsonArray a = d["m"].to<JsonArray>();
    a.add(m.startWh);
    a.add(m.endWh);
    a.add(m.first ? (int32_t)(m.first - l.t0) : 0);
    a.add(m.last ? (int32_t)(m.last - now) : 0);
    a.add(m.polls);
    a.add(m.maxGap);
    if (m.failures || m.noPower || m.noEnergy || m.resets || m.ampsOnly || m.errors) {
      a.add(m.failures);
      a.add(m.noPower);
      a.add(m.noEnergy);
      a.add(m.resets);
      a.add(m.ampsOnly);
      a.add(m.errors);
    }
    auto &points = checks[i].points;
    if (!points.empty()) {
      size_t bytes = points.size() * sizeof(Checkpoint);
      std::vector<uint8_t> encoded(4 * ((bytes + 2) / 3) + 1, 0);
      if (!mbedtls_base64_encode(encoded.data(), encoded.size(), &n, (uint8_t *)points.data(), bytes))
        d["z"] = String((const char *)encoded.data());
      points.clear();
    }
    auto &trace = traces[i].data;
    if (!trace.empty()) {
      std::vector<uint8_t> encoded(4 * ((trace.size() + 2) / 3) + 1, 0);
      if (!mbedtls_base64_encode(encoded.data(), encoded.size(), &n, trace.data(), trace.size()))
        d["tr2"] = String((const char *)encoded.data());
      traces[i].clear();
    }
    m.next();
  }
  queueSealed(o, d);
  Serial.printf("[hist] %s batch %lu: %u B of changes over %lus\n", PLUGS[i].mac, (unsigned long)seq[o],
                (unsigned)l.buf.size(), (unsigned long)(now - l.t0));
  l.begin(now);
}

// Once per finished (local) day: what the controller's data went on, as a
// history batch of its own ({"u": day, ...}) so the collector files it with
// the rest and the web app can show past days. Each owner gets a copy.
static void usageSummary() {
  LinkInfo li = linkInfo();
  if (!li.prevDay || li.prevDay == prefs->getUInt("ud", 0)) return;
  prefs->putUInt("ud", li.prevDay);
  JsonDocument d;
  d["u"] = li.prevDay;
  d["d"] = li.prevBytes;
  d["m"] = li.month;
  JsonArray ub = d["ub"].to<JsonArray>();
  for (uint32_t v : {li.prevUse.conn, li.prevUse.tx, li.prevUse.rx, li.prevUse.pkt, li.prevUse.ka}) ub.add(v);
  JsonArray us = d["us"].to<JsonArray>();
  us.add(li.prevUse.sess);
  us.add(li.prevUse.fresh);
  JsonArray un = d["un"].to<JsonArray>();
  for (uint16_t v : li.prevUse.n) un.add(v);
  for (uint8_t o = 0; o < OWNER_COUNT; o++) queueSealed(o, d);
  Serial.printf("[hist] usage summary for %u: %u B\n", li.prevDay, li.prevBytes);
}

void histLoop() {
#ifdef PROBE_PLUG
  static uint32_t lastProbeCheck = 0;
  if (millis() - lastProbeCheck >= 100 && clockOk()) {
    lastProbeCheck = millis();
    readProbe();
  }
#endif
  static uint32_t lastMs = 0;
  if (millis() - lastMs < 1000 || !clockOk()) return;
  lastMs = millis();
  uint32_t now = time(nullptr);
  for (uint8_t o = 0; o < OWNER_COUNT; ++o) streamWatch(o);
  usageSummary();
  for (int i = 0; i < PLUG_COUNT; i++) {
    if (!started[i]) continue;
    HistLog &l = logs[i];
    uint32_t age = now - l.t0;
    if (age < MIN_BATCH_S) continue;
    size_t bytes = l.buf.size() + traces[i].data.size() + checks[i].points.size() * sizeof(Checkpoint);
    if ((age >= BATCH_S && (!l.buf.empty() || traces[i].fast)) ||
        age >= QUIET_BATCH_S || bytes >= BATCH_MAX_BYTES)
      sendBatch(i, now);
  }
  // One message per second at most, and only while the link is up, so a long
  // outage leaves batches here instead of overflowing the link's queue.
  // Past the data reserve they wait here for tomorrow (the backlog holds days).
  LinkInfo li = linkInfo();
  if (!li.online || li.saving) return;
  for (auto &b : backlog) {
    if (!b.pending) continue;
    std::vector<uint8_t> copy = b.data;
    linkPublish(base(b.owner) + "h/" + b.seq, std::move(copy));
    linkCount(U_HIST);
    b.pending = false;
    break;
  }
}

bool histInbound(const String &topic, const uint8_t *data, size_t len) {
  for (uint8_t o = 0; o < OWNER_COUNT; o++) {
    if (topic != base(o) + "hr") continue;
    if (!len) return true;  // the collector cleared its request
    String json;
    JsonDocument d;
    if (!openMsg(OWNERS[o].hkey, topic, data, len, json) || deserializeJson(d, json)) {
      Serial.println("[hist] rejected resend request");
      return true;
    }
    uint32_t t = d["t"] | 0u;
    if (t <= lastReq[o]) return true;  // already handled (retained copy on reconnect)
    lastReq[o] = t;
    prefs->putUInt(("hr" + String(o)).c_str(), t);
    int day = time(nullptr) / 86400;
    if (day != resendDay) resendDay = day, resendsToday = 0;
    int n = 0;
    for (uint32_t q : d["r"].as<JsonArray>()) {
      for (auto &b : backlog) {
        if (b.owner == o && b.seq == q && !b.pending && resendsToday < RESENDS_PER_DAY) {
          b.pending = true;
          resendsToday++;
          n++;
        }
      }
    }
    Serial.printf("[hist] resend request: %d of %u batches still here\n", n, (unsigned)d["r"].size());
    return true;
  }
  return false;
}
