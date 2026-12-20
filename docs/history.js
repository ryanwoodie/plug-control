// Plug history: the controller's change logs (firmware/src/histlog.h), filed
// hourly by tools/collect_history.py into the `history` branch as sealed
// "<seq> <base64>" lines, plus any batches still on the broker (not filed
// yet). Uses app.js globals: session, open(), esc(), $, nowS.
'use strict';

let HISTORY_BASE = 'https://raw.githubusercontent.com/ryanwoodie/plug-control/history/history/';
const DRAW_W = 3;      // matches HIST_DRAW_W in firmware
const RAPID_S = 30;    // heat cycles shorter than this are flagged
const GAP_S = 90;      // missing coverage longer than this shows as "no data"
const WINDOWS = [[86400, 'Whole day'], [6 * 3600, '6 h'], [3600, '1 h'], [900, '15 min']];

const hist = {
  batches: new Map(),   // seq -> decoded batch
  usage: new Map(),     // YYYYMMDD (local; UTC before firmware 1.3) -> the controller's data use that day
  months: new Map(),    // 'YYYY-MM' -> Promise (loaded once per page view)
  mac: null, day: 0, win: 86400, from: 0,
};

const histBase = () => session.topics.c.slice(0, -1);   // 'plugctl/<tid>/'
const histTid = () => histBase().split('/')[1];

function nearestTemp(points, time, limit = 3) {
  let lo = 0, hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid].t < time) lo = mid + 1;
    else hi = mid;
  }
  const before = points[lo - 1], after = points[lo];
  const p = before && (!after || time - before.t <= after.t - time) ? before : after;
  return p && Math.abs(p.t - time) <= limit ? p.c.toFixed(1) : '–';
}

function decodeTrace(b) {
  const bytes = Uint8Array.from(atob(b.tr2), c => c.charCodeAt(0));
  const view = new DataView(bytes.buffer), out = [];
  let t = b.a, c = 0;
  const add = (dt, delta) => {
    t += dt;
    c += delta;
    out.push({ t, c: c / 10 });
  };
  for (let i = 0; i < bytes.length;) {
    const v = bytes[i++];
    if (v <= 120) {
      add(2, Math.floor(v / 11) - 5);
      add(2, v % 11 - 5);
    } else if (v >= 128 && v <= 191) {
      for (let n = 0; n < v - 127; n++) add(2, 0);
    } else if (v >= 192 && v <= 239) {
      add(((v - 192) >> 4) + 1, (v & 15) - 8);
    } else if (v === 240) {
      t = b.a + view.getUint16(i, true);
      c = view.getInt16(i + 2, true);
      i += 4;
      add(0, 0);
    } else if (v >= 241 && v <= 244) {
      add(300 + v - 241, view.getInt8(i++));
    } else throw Error('Invalid probe record');
  }
  return out;
}

function decodeTemps(b) {
  if (b.tr2) return decodeTrace(b);
  const bytes = Uint8Array.from(atob(b.tr || ''), c => c.charCodeAt(0));
  const view = new DataView(bytes.buffer), out = [];
  let t = b.a, c = 0;
  for (let i = 0; i < bytes.length;) {
    const v = bytes[i++];
    if (v === 240) {
      t = b.a + view.getUint16(i, true);
      c = view.getInt16(i + 2, true);
      i += 4;
    } else {
      t += v >> 4;
      c += (v & 15) - 8;
    }
    out.push({ t, c: c / 10 });
  }
  return out;
}

function tempsFor(mac, from, to) {
  return [...hist.batches.values()].filter(b => b.mac === mac && b.a < to && b.b >= from)
    .flatMap(b => b.temps).filter(p => p.t >= from && p.t < to).sort((a,b) => a.t - b.t);
}

// Live frames travel separately from retained commands and archived history.
// The controller enforces the five-minute timeout even if this tab closes.
let live = null;
async function requestWatch(w, stop) {
  if (!client?.connected) return;
  const topic = session.topics.x;
  const body = await seal(topic, { watch: w.id, t: nowS(), p: w.mac, stop });
  client.publish(topic, body, { retain: false, qos: 1 });
}

function finishWatch(cancel = true) {
  if (!live?.active) return;
  live.active = false;
  clearInterval(live.timer);
  if (cancel) requestWatch(live, true);
  renderWatch();
}

function startWatch() {
  if (live?.active || !client?.connected || status?.net?.sv || status?.net?.cap) return;
  live = { active: true, id: hex(crypto.getRandomValues(new Uint8Array(4))), mac: hist.mac,
    start: nowS(), power: [], temps: [] };
  live.timer = setInterval(() => {
    if (nowS() - live.start >= 300) finishWatch(false);
    else renderWatch();
  }, 1000);
  requestWatch(live, false);
  renderWatch();
}

function liveFrame(msg) {
  if (!live?.active || msg.id !== live.id || !Array.isArray(msg.r)) return;
  for (const [offset, value, on] of msg.r) {
    const t = msg.t + offset;
    if (on === undefined) live.temps.push({ t, c: value / 10 });
    else live.power.push({ t, w: value, on: !!on });
  }
  live.received = nowS();
  renderWatch(true);
}

function renderWatch(redraw = false) {
  const box = $('watch');
  if (!box || !fwAtLeast('1.5') || status?.p?.[hist.mac]?.w === undefined) return;
  const w = live?.mac === hist.mac ? live : null;
  const blocked = !client?.connected || status.net?.sv || status.net?.cap;
  const active = !!w?.active;
  if (!box.querySelector('button')) {
    box.innerHTML = '<button data-h="watch"></button> <span class="small muted" id="watchState"></span><p id="watchReadout" class="small"></p><div id="liveChart" class="chart"></div>';
    redraw = true;
  }
  const btn = box.querySelector('button');
  btn.disabled = !active && !!blocked;
  btn.textContent = active ? 'Stop live' : 'Watch live · 5 min';
  $('watchState').textContent = active ? Math.max(0, 300 - nowS() + w.start) + ' s left' :
    blocked ? 'Requires a connection and available data' : 'About 10 KB per session';
  const p = w?.power.at(-1), temp = w?.temps.at(-1);
  const late = active && nowS() - (w.received || w.start) > 22;
  $('watchReadout').textContent = !w ? 'Compare power and probe temperature every 10 seconds.' :
    (active ? late ? 'Updates delayed · ' : '' : 'Ended · ') +
    (!p && !temp ? 'No samples yet' : fmtClock(Math.max(p?.t || 0, temp?.t || 0), true) + ' · ' +
    (p && p.w >= 0 && (!temp || temp.t - p.t < 8) ? p.w + ' W' : 'No watts') + ' · ' +
    (temp && (!p || p.t - temp.t < 12) ? temp.c.toFixed(1) + ' °C' : 'No probe'));
  if (!w || (!p && !temp)) { $('liveChart').innerHTML = ''; return; }
  if (!redraw) return;
  const spans = w.power.map((point, i) => ({ ...point, ok: point.w >= 0, t0: point.t,
    t1: Math.min(w.power[i+1]?.t ?? point.t + 1, point.t + 4) }));
  const start = Math.min(w.power[0]?.t ?? Infinity, w.temps[0]?.t ?? Infinity);
  drawChart($('liveChart'), spans, start, Math.max(start + 60, (p?.t || 0) + 1, (temp?.t || 0) + 1), true, w.temps, true);
}
window.addEventListener('pagehide', () => finishWatch());
document.addEventListener('visibilitychange', () => { if (document.hidden) finishWatch(); });

function decodeBatch(b) {
  const bytes = Uint8Array.from(atob(b.e || ''), (c) => c.charCodeAt(0));
  const ev = [];
  let i = 0, t = b.a;
  const varint = () => {
    let v = 0, s = 0, x;
    do { x = bytes[i++]; v += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80);
    return v;
  };
  while (i < bytes.length) {
    const v = varint();
    t += Math.floor(v / 4);
    const kind = v & 3;
    ev.push({ t, kind, w: kind === 0 ? varint() : null });
  }
  return { temps: decodeTemps(b), m: b.m, z: b.z, mac: b.p, seq: b.q, a: b.a, b: b.b, start: { ok: !!b.s[0], on: !!b.s[1], w: b.s[2] }, ev };
}

function histAdd(msg) {
  if (msg && msg.u) hist.usage.set(msg.u, msg);   // daily data-use summary (firmware 1.2+)
  else if (msg && msg.q && msg.p) hist.batches.set(msg.q, decodeBatch(msg));
}

// ---- controller data use, past days --------------------------------------------
const ymUTC = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
async function showUsage() {
  const el = $('usageDays');
  el.innerHTML = '<p class="muted small">Loading…</p>';
  const now = new Date();
  await Promise.all([ymUTC(now), ymUTC(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)))].map(loadMonth));
  const days = [...hist.usage.values()].sort((a, b) => b.u - a.u).slice(0, 45);
  if (!days.length) { el.innerHTML = '<p class="muted small">No days filed yet (needs firmware 1.2; the first one arrives after the next day reset).</p>'; return; }
  const label = (u) => new Date(Date.UTC(Math.floor(u / 10000), Math.floor(u / 100) % 100 - 1, u % 100)).toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const rows = days.map((d) => {
    const [conn, tx, rx, pkt, ka] = d.ub || [];
    const [sess, fresh] = d.us || [];
    return `<tr><td>${label(d.u)}</td><td><b>${kb(d.d)}</b></td><td>${kb(ka || 0)}</td><td>${kb(conn || 0)} <span class="muted">(${sess || 0}${fresh ? `, ${fresh} fresh` : ''})</span></td>
      <td>${kb(tx || 0)}</td><td>${kb(rx || 0)}</td><td>${kb(pkt || 0)}</td><td class="small">${usageMsgs(d.un).join(', ') || '–'}</td></tr>`;
  }).join('');
  el.innerHTML = `<div class="scroll"><table class="usage"><thead><tr><th>Day</th><th>Total</th><th>Keep-alive</th><th>Connecting (sessions)</th><th>Sent</th><th>Received</th><th>Overhead</th><th>Messages</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="muted small">Estimated. Days run midnight to midnight local time; days before firmware 1.3 ran on UTC (ending ${fmtClock(Date.UTC(2000, 0, 1) / 1000)} here).</p>`;
}


async function loadMonth(ym) {
  if (!hist.months.has(ym)) {
    hist.months.set(ym, (async () => {
      const r = await fetch(`${HISTORY_BASE}${histTid()}/${ym}.txt`, { cache: 'no-cache' });
      if (!r.ok) return;
      for (const line of (await r.text()).split('\n')) {
        const [q, b64] = line.split(' ');
        if (!b64 || hist.batches.has(+q)) continue;
        try { histAdd(await open(`${histBase()}h/${q}`, unb64(b64))); } catch {}
      }
    })().catch(() => {}));
  }
  return hist.months.get(ym);
}

// Spans of constant state [{t0, t1, ok, on, w}] for one plug, sorted. Time
// not covered by any batch is left out (it shows as "no data").
function spansFor(mac) {
  const bs = [...hist.batches.values()].filter((b) => b.mac === mac).sort((x, y) => x.a - y.a);
  const out = [];
  for (const b of bs) {
    let st = { ...b.start }, t = b.a;
    const push = (t1) => { if (t1 > t) out.push({ t0: t, t1, ok: st.ok, on: st.on, w: st.w }); t = Math.max(t, t1); };
    for (const e of b.ev) {
      push(e.t);
      if (e.kind === 0) st.w = e.w;
      else if (e.kind === 1) st.on = false, st.ok = true;
      else if (e.kind === 2) st.on = true, st.ok = true;
      else st.ok = false;
    }
    push(b.b);
  }
  return out;
}

function clip(spans, t0, t1) {
  return spans.filter((s) => s.t1 > t0 && s.t0 < t1).map((s) => ({ ...s, t0: Math.max(s.t0, t0), t1: Math.min(s.t1, t1) }));
}

// Heat cycles: runs of drawing (> DRAW_W) while the plug answered.
function cycles(spans) {
  const out = [];
  let cur = null;
  for (const s of spans) {
    const drawing = s.ok && s.w > DRAW_W;
    if (drawing && cur && s.t0 - cur.t1 < 1) { cur.t1 = s.t1; cur.wh += s.w * (s.t1 - s.t0) / 3600; continue; }
    if (cur) out.push(cur), cur = null;
    if (drawing) cur = { t0: s.t0, t1: s.t1, wh: s.w * (s.t1 - s.t0) / 3600 };
  }
  if (cur) out.push(cur);
  return out;
}

function stats(spans, t0, t1) {
  const metered = spans.some((s) => s.w >= 0);
  let onS = 0, drawS = 0, wh = 0, cover = 0;
  for (const s of spans) {
    const d = s.t1 - s.t0;
    if (!s.ok) continue;
    cover += d;
    if (s.on) onS += d;
    if (s.w > DRAW_W) drawS += d, wh += s.w * d / 3600;
  }
  const cyc = cycles(spans);
  // Min/max/average only over cycles that start and end inside the window.
  const whole = cyc.filter((c) => c.t0 > t0 && c.t1 < t1).map((c) => c.t1 - c.t0);
  return {
    metered, onS, drawS, wh, cover, cyc,
    shortest: whole.length ? Math.min(...whole) : null,
    longest: whole.length ? Math.max(...whole) : null,
    avg: whole.length ? whole.reduce((a, b) => a + b, 0) / whole.length : null,
    rapid: cyc.filter((c) => c.t1 - c.t0 < RAPID_S && c.t0 > t0 && c.t1 < t1).length,
  };
}

// ---- view ---------------------------------------------------------------------
const fmtSecs = (s) => (s == null ? '–' : s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);
const fmtClock = (t, secs) => new Date(t * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', ...(secs ? { second: '2-digit' } : {}) });
const dayStart = (t) => { const d = new Date(t * 1000); d.setHours(0, 0, 0, 0); return d.getTime() / 1000; };
const monthOf = (t) => { const d = new Date(t * 1000); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; };

async function openHistory(mac) {
  hist.mac = mac;
  hist.day = dayStart(nowS());
  hist.win = 86400;
  hist.from = hist.day;
  $('plugs').hidden = true;
  $('device').hidden = true;
  $('history').hidden = false;
  window.scrollTo(0, 0);
  await histLoadAndDraw();
}

function closeHistory() {
  finishWatch();
  live = null;
  $('history').hidden = true;
  $('plugs').hidden = false;
  $('device').hidden = false;
}

async function histLoadAndDraw() {
  const t1 = hist.day + 86400;
  histDraw(true);
  // A batch is filed in the month it arrived, which can be after its day.
  const months = new Set([monthOf(hist.day), monthOf(t1), monthOf(t1 + 86400 * 3)]);
  await Promise.all([...months].filter((m) => m <= monthOf(nowS())).map(loadMonth));
  histDraw(false);
}

// Compare complete meter intervals even when a zoom window cuts through one.
// Never prorate a counter delta or bridge a missing batch.
function meterDetails(mac, from, to) {
  const batches = [...hist.batches.values()].filter(b => b.mac === mac && b.m && b.a < to && b.b > from)
    .sort((a, b) => a.a - b.a);
  if (!batches.length) return '';
  const all = spansFor(mac);
  const rows = [], points = [];
  for (const b of batches) {
    const [start, end, left, right, polls, gap, failed = 0, missingW = 0, missingWh = 0,
      resets = 0, amps = 0, faults = 0] = b.m;
    const a = b.a + left, z = b.b + right;
    const valid = start >= 0 && end >= start && z > a && !resets;
    const spans = valid ? clip(all, a, z) : [];
    const st = stats(spans, a, z);
    const coverage = spans.reduce((sum, s) => sum + (s.ok ? s.t1 - s.t0 : 0), 0);
    const estimated = valid && coverage === z - a && st.metered && !missingW;
    const issues = [[failed, 'failed polls'], [missingW, 'missing W'], [missingWh, 'missing Wh'],
      [resets, 'counter drops'], [amps, 'current ≥0.1 A with ≤3 W'], [faults, 'polls with Shelly errors']]
      .filter(([n]) => n).map(([n, label]) => n + ' ' + label);
    const diff = end - start - st.wh;
    rows.push(`<tr><td>${fmtClock(valid ? a : b.a, true)} – ${fmtClock(valid ? z : b.b, true)}</td>
      <td>${valid ? end - start : '–'}</td><td>${estimated ? st.wh.toFixed(1) : '–'}</td>
      <td>${estimated ? diff.toFixed(1) : '–'}</td></tr>
      <tr><td colspan="4" class="small muted">${start >= 0 ? start : '–'} → ${end >= 0 ? end : '–'} Wh · ${polls} good polls · longest poll gap ${gap}s
      ${issues.length ? ' · ' + issues.join(' · ') : ''}</td></tr>`);
    const data = new DataView(Uint8Array.from(atob(b.z || ''), c => c.charCodeAt(0)).buffer);
    for (let i = 0; i + 8 <= data.byteLength; i += 8) {
      const t = b.a + data.getUint16(i, true);
      if (t < from || t >= to) continue;
      const temp = data.getInt16(i + 2, true), wh = data.getInt32(i + 4, true);
      points.push(`<tr><td>${fmtClock(t, true)}</td><td>${wh < 0 ? '–' : wh}</td><td>${temp === -32768 ? '–' : (temp / 10).toFixed(1)}</td></tr>`);
    }
  }
  return `<details><summary>Shelly meter and diagnostics</summary>
    <p class="small muted">Whole batches overlapping this view. Difference is metered Wh minus estimated Wh from the power trace. Missing watts hold the previous value in the trace.</p>
    <div class="scroll"><table class="cyc"><thead><tr><th>Interval</th><th>Meter Wh</th><th>Est. Wh</th><th>Diff. Wh</th></tr></thead>
    <tbody>${rows.join('')}</tbody></table></div></details>
    ${points.length ? `<details><summary>Meter and temperature (${points.length})</summary>
    <table class="cyc"><thead><tr><th>Time</th><th>Total Wh</th><th>Probe °C</th></tr></thead><tbody>${points.join('')}</tbody></table></details>` : ''}`;
}

function histDraw(loading) {
  const el = $('history');
  const name = config?.p?.[hist.mac]?.n || status?.p?.[hist.mac]?.n || hist.mac;
  const t0 = hist.from, t1 = Math.min(hist.from + hist.win, hist.day + 86400);
  const spans = clip(spansFor(hist.mac), t0, t1);
  const st = stats(spans, t0, t1);
  const temps = tempsFor(hist.mac, t0, t1);
  const starts = new Set(), stops = new Set();
  for (const s of spans) {
    if (s.ok && s.w >= 0 && s.w <= DRAW_W) {
      starts.add(s.t1);
      stops.add(s.t0);
    }
  }
  const dayLabel = new Date(hist.day * 1000).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  const zoomed = hist.win < 86400;
  const tile = (label, value, note = '') => `<div class="tile"><span class="tl">${label}</span><span class="tv">${value}</span>${note ? `<span class="tn">${note}</span>` : ''}</div>`;
  const tiles = st.metered ? [
    tile('Heat cycles', st.cyc.length, st.rapid ? `<span class="flag">⚠ ${st.rapid} under ${RAPID_S} s</span>` : ''),
    tile('Drawing', fmtSecs(st.drawS), st.onS ? `${Math.round(100 * st.drawS / st.onS)}% of plug-on time` : ''),
    tile('Cycle length', fmtSecs(st.avg), st.shortest != null ? `${fmtSecs(st.shortest)} – ${fmtSecs(st.longest)}` : ''),
    tile('Avg while drawing', st.drawS ? `${Math.round(st.wh * 3600 / st.drawS)} W` : '–'),
    tile('Estimated energy', `${(st.wh / 1000).toFixed(3)} kWh`),
    tile('Plug on', fmtSecs(st.onS)),
  ] : [tile('Plug on', fmtSecs(st.onS)), tile('Times switched on', spans.filter((s, i) => s.on && s.ok && !(spans[i - 1]?.on)).length)];
  const empty = !spans.length;
  el.innerHTML = `
    <section class="card">
      <div class="row between">
        <button class="link" id="histBack">← Back</button>
        <span class="muted small">${loading ? 'Loading…' : 'Filed hourly, so the last hour may not show yet'}</span>
      </div>
      <h2>${esc(name)}</h2>
      <div id="watch"></div>
      <div class="row hist-nav">
        <button data-h="prevDay" aria-label="Previous day">◀</button>
        <b>${dayLabel}</b>
        <button data-h="nextDay" aria-label="Next day" ${hist.day + 86400 > nowS() ? 'disabled' : ''}>▶</button>
        <select id="histWin" aria-label="Time window">${WINDOWS.map(([s, l]) => `<option value="${s}" ${s === hist.win ? 'selected' : ''}>${l}</option>`).join('')}</select>
        ${zoomed ? `<span class="pan"><button data-h="back" aria-label="Earlier">‹</button><span class="small">${fmtClock(t0)} – ${fmtClock(t1)}</span><button data-h="fwd" aria-label="Later">›</button></span>` : ''}
      </div>
      <div class="tiles ${loading ? 'dim' : ''}">${tiles.join('')}</div>
      ${!st.metered && !empty ? '<p class="muted small">This plug has no power meter, so this shows when it was switched on.</p>' : ''}
      <div class="chart ${loading ? 'dim' : ''}" id="histChart">${empty && !loading ? '<p class="muted">No history for this time. Recording starts once the controller has the history update.</p>' : ''}</div>
      <p class="key small muted"><span class="ki"><i class="k-on"></i>Plug on</span><span class="ki"><i class="k-gap"></i>No data</span>${st.metered ? '<span>Drag across the chart or pick a window to zoom</span>' : ''}</p>
      ${meterDetails(hist.mac, t0, t1)}
      ${st.metered && st.cyc.length ? `<details><summary>Heat cycles (${st.cyc.length})</summary>
        ${temps.length ? '<p class="small muted">Nearest probe reading within 3 seconds of each observed power transition.</p>' : ''}
        <div class="scroll"><table class="cyc"><thead><tr><th>Start</th><th>Length</th><th>Avg W</th>${temps.length ? '<th>Start °C</th><th>Stop °C</th>' : ''}<th>Off before</th></tr></thead><tbody>
        ${st.cyc.map((c, i) => `<tr class="${c.t1 - c.t0 < RAPID_S ? 'rapid' : ''}"><td>${fmtClock(c.t0, true)}</td><td>${fmtSecs(c.t1 - c.t0)}</td>
          <td>${Math.round(c.wh * 3600 / (c.t1 - c.t0))}</td>
          ${temps.length ? `<td>${starts.has(c.t0) ? nearestTemp(temps, c.t0) : '–'}</td><td>${stops.has(c.t1) ? nearestTemp(temps, c.t1) : '–'}</td>` : ''}
          <td>${i ? fmtSecs(c.t0 - st.cyc[i - 1].t1) : '–'}</td></tr>`).join('')}
        </tbody></table></div></details>` : ''}
    </section>`;
  renderWatch(true);
  if (!empty) drawChart($('histChart'), spans, t0, t1, st.metered, temps);
}

function niceMax(v) {
  if (v <= 10) return 10;
  const p = 10 ** Math.floor(Math.log10(v)), m = v / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
}

function drawChart(el, spans, t0, t1, metered, temps = [], watching = false) {
  const hatch = watching ? 'liveHatch' : 'hatch';
  const W = el.clientWidth || 600, H = metered ? 220 : 56, L = metered ? 44 : 4, R = temps.length ? 46 : 4, T = 10, B = 22;
  const x = (t) => L + (t - t0) / (t1 - t0) * (W - L - R);
  const ymax = niceMax(Math.max(10, ...spans.map((s) => s.w || 0)) * 1.1);
  const y = (w) => T + (1 - w / ymax) * (H - T - B);
  // Time labels at least ~70 px apart, on round clock intervals.
  const tickS = [15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600].find((s) => (W - L - R) * s / (t1 - t0) >= 70) || 21600;
  let svg = `<svg width="${W}" height="${H}" role="img" aria-label="Power draw over time">
    <defs><pattern id="${hatch}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <line x1="0" y1="0" x2="0" y2="6" class="hatch"/></pattern></defs>
    <rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="url(#${hatch})"/>`;
  // Covered time is painted over the hatching; plug-on time gets a wash.
  // Merged first: thousands of thin touching rects would let the hatching
  // show through their anti-aliased edges.
  const bands = [];
  for (const s of spans) {
    if (!s.ok) continue;
    const b = bands.at(-1);
    if (b && b.on === s.on && s.t0 - b.t1 < 1) b.t1 = s.t1; else bands.push({ t0: s.t0, t1: s.t1, on: s.on });
  }
  for (const b of bands) svg += `<rect x="${x(b.t0)}" y="${T}" width="${Math.max(0.5, x(b.t1) - x(b.t0))}" height="${H - T - B}" class="${b.on ? (metered ? 'band-on' : 'band-on solid') : 'band-off'}"/>`;
  if (metered) {
    for (let w = 0; w <= ymax; w += ymax / 4) {
      svg += `<line x1="${L}" x2="${W - R}" y1="${y(w)}" y2="${y(w)}" class="grid"/><text x="${L - 6}" y="${y(w) + 4}" class="ax" text-anchor="end">${Math.round(w)}${w === ymax ? ' W' : ''}</text>`;
    }
    let line = '', area = '', prev = null;
    for (const s of spans) {
      if (!s.ok || s.w < 0) { prev = null; continue; }
      const a = x(s.t0), b = x(s.t1), v = y(s.w);
      if (prev && Math.abs(prev - s.t0) < 1) line += `V${v}H${b}`; else line += `M${a},${v}H${b}`;
      area += `M${a},${y(0)}V${v}H${b}V${y(0)}Z`;
      prev = s.t1;
    }
    svg += `<path d="${area}" class="area"/><path d="${line}" class="pline"/>`;
  }
  if (temps.length) {
    const values = temps.map(p => p.c);
    const lo = Math.min(...values), hi = Math.max(...values);
    const center = (lo + hi) / 2, half = Math.max(0.5, (hi - lo) * 0.58);
    const ty = c => T + (center + half - c) / (2 * half) * (H - T - B);
    const color = 'var(--danger)';
    for (const c of [center - half, center, center + half]) {
      svg += `<text x="${W - R + 4}" y="${ty(c)+4}" font-size="11" fill="${color}">${c.toFixed(1)}°</text>`;
    }
    let path = '', prev = null;
    for (const p of temps) {
      const move = !prev || p.t - prev.t > 12;
      path += `${move ? 'M' : 'L'}${x(p.t).toFixed(1)},${ty(p.c).toFixed(1)}${move ? 'h0.1' : ''}`;
      prev = p;
    }
    svg += `<path d="${path}" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  const firstTick = Math.ceil((t0 - dayStart(t0)) / tickS) * tickS + dayStart(t0);
  for (let t = firstTick; t <= t1; t += tickS) {
    const edge = x(t) < L + 28 || x(t) > W - R - 28;  // a label there would spill out or crowd its neighbour
    svg += `<line x1="${x(t)}" x2="${x(t)}" y1="${H - B}" y2="${H - B + 4}" class="grid"/>${edge ? '' : `<text x="${x(t)}" y="${H - 6}" class="ax" text-anchor="middle">${fmtClock(t, tickS < 60)}</text>`}`;
  }
  svg += `<line data-hx y1="${T}" y2="${H - B}" class="cross" visibility="hidden"/><rect data-hsel y="${T}" height="${H - T - B}" class="sel" visibility="hidden"/></svg>
    <div class="tip" data-htip hidden></div>`;
  el.innerHTML = svg + (temps.length ? '<div class="key small"><b style="color:var(--accent)">Power · W</b><b style="color:var(--danger)">Probe · °C</b></div>' : '');

  const svgEl = el.querySelector('svg'), tip = el.querySelector('[data-htip]'), hx = el.querySelector('[data-hx]'), sel = el.querySelector('[data-hsel]');
  const tAt = (px) => t0 + (px - L) / (W - L - R) * (t1 - t0);
  let dragFrom = null;
  const px = (e) => e.clientX - svgEl.getBoundingClientRect().left;
  svgEl.addEventListener('pointermove', (e) => {
    const p = Math.min(W - R, Math.max(L, px(e))), t = tAt(p);
    const s = spans.find((z) => z.t0 <= t && t < z.t1);
    hx.setAttribute('x1', p); hx.setAttribute('x2', p); hx.setAttribute('visibility', 'visible');
    tip.hidden = false;
    tip.textContent = '';
    const v = document.createElement('b');
    v.textContent = !s || !s.ok ? 'No data' : metered ? `${s.w} W` : s.on ? 'On' : 'Off';
    const sub = document.createElement('span');
    sub.textContent = `${fmtClock(t, true)}${s && s.ok && metered ? ` · plug ${s.on ? 'on' : 'off'}` : ''}`;
    const nearest = nearestTemp(temps, t, 3);
    if (nearest !== '–') v.textContent += ' · ' + nearest + ' °C';
    tip.append(v, sub);
    tip.style.left = `${Math.min(p + 10, W - 150)}px`;
    if (dragFrom != null) {
      sel.setAttribute('x', Math.min(dragFrom, p)); sel.setAttribute('width', Math.abs(p - dragFrom)); sel.setAttribute('visibility', 'visible');
    }
  });
  svgEl.addEventListener('pointerleave', () => { tip.hidden = true; hx.setAttribute('visibility', 'hidden'); });
  svgEl.addEventListener('pointerdown', (e) => { if (!watching && e.pointerType === 'mouse') dragFrom = Math.max(L, px(e)); });
  svgEl.addEventListener('pointerup', (e) => {
    if (dragFrom == null) return;
    const a = tAt(Math.min(dragFrom, px(e))), b = tAt(Math.max(dragFrom, px(e)));
    dragFrom = null;
    sel.setAttribute('visibility', 'hidden');
    if (b - a < 30) return;
    hist.from = Math.floor(a);
    hist.win = Math.ceil(b - a);
    histDraw(false);
  });
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-h], #histBack');
  if (!b) return;
  if (b.id === 'histBack') return closeHistory();
  const h = b.dataset.h;
  if (h === 'watch') return live?.active ? finishWatch() : startWatch();
  if (h === 'prevDay' || h === 'nextDay') {
    const d = new Date(hist.day * 1000);
    d.setDate(d.getDate() + (h === 'prevDay' ? -1 : 1));
    hist.day = d.getTime() / 1000;
    hist.from = hist.day;
    hist.win = 86400;
    return histLoadAndDraw();
  }
  if (h === 'back' || h === 'fwd') {
    hist.from = Math.min(hist.day + 86400 - hist.win, Math.max(hist.day, hist.from + (h === 'back' ? -1 : 1) * hist.win * 0.75));
    histDraw(false);
  }
});

document.addEventListener('change', (e) => {
  if (e.target.id !== 'histWin') return;
  const mid = hist.from + hist.win / 2;
  hist.win = +e.target.value;
  hist.from = Math.max(hist.day, Math.min(hist.day + 86400 - hist.win, Math.round(mid - hist.win / 2)));
  histDraw(false);
});

window.addEventListener('resize', () => { if (!$('history').hidden) histDraw(false); });
