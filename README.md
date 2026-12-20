# Plug Control

Remote control for Shelly and TP-Link Kasa smart plugs over a 1NCE IoT SIM, built to last
10 years on 500 MB of data.

```
 Shelly/Kasa plugs ──Wi-Fi (private, no internet)──> LilyGo T-A7670G ──LTE / 1NCE──> MQTT broker <──wss── web app (GitHub Pages)
```

- **Plugs never touch the internet.** The LilyGo runs its own WPA2 network
  (`PlugCtl-xxxxxxxx`) with no route out; plugs get fixed IPs
  (192.168.4.200+) and their own AP, Bluetooth and cloud are switched off.
- **Schedules run on the controller**, using network/GPS time, so they keep
  working without cell coverage. Timers and schedule end times are also set
  on the plug itself (`toggle_after`), so a plug still turns off if the
  controller loses power.
- **One MQTT session** on the SIM. Idle cost is a TCP keep-alive probe every 5 min;
  status is sent only when something changes, plus every 6 h.
- **End-to-end encrypted.** Each owner's messages are AES-128-GCM with a key
  derived from their password (PBKDF2-SHA256, 100k rounds). The topic name
  is derived from the key too, so this public repo and the public broker hold
  nothing usable, and owners cannot see or control each other's plugs.
- **Data guard.** The firmware estimates SIM usage and goes quiet for the rest
  of the day/month past 150 KB/day or 3 MB/month (`firmware/include/board.h`).
  From firmware 1.2, past 100 KB/day (2.7 MB/month) it turns on a data saver
  first: refreshes go unanswered, and plug Wi-Fi blips, rotation switches,
  power follow-ups and history wait, so On/Off and timers keep working. A plug
  that keeps dropping off Wi-Fi is reported at most every 20 minutes after 3
  reports in an hour, and more than 4 MQTT sessions in an hour spaces the next
  one 15 minutes out. From firmware 1.3 the day and month run on the
  site's local time (the first owner's time zone setting); 1.2 used UTC.
  The device panel shows what today's data went on.
  Past the cap it sends one last report saying so, then checks in briefly at
  the top of each hour (every 6 h from local midnight for the monthly cap,
  ~1 KB each). The
  web app explains the saver or cap and has an "Allow 50 KB more today"
  button, which raises both limits for the day (and the month's by the same)
  as soon as the controller sees it: at once in saver mode, at the next
  check-in when capped.
- **Web app refresh.** The app asks for a fresh status by itself only once per
  page load, while the page is on screen, and at most every 15 minutes per
  browser; reconnecting to the broker never triggers it.

## Features (web app)

On / Off / Timer, repeating schedules (days + start + duration), one-time
runs, on/off rotations, plug rename, optional auto-off for manual "On", site
time zone, live watts/volts/kWh, cell signal, SIM data estimate, GPS location,
and a per-plug history page (below).

There is also an on-site page at `http://192.168.4.1` for anyone joined to
the controller's Wi-Fi, which works with no cell service.

**Rotations** ("on 15 min, off 45 min, for 4 h", in repeating or one-time
schedules): firmware 1.2+ runs them itself from one schedule entry, and
reports only that the plug is rotating (and until when), not each switch, so
even 5 on / 5 off all day costs almost no SIM data; the History page shows
every switch. Pressing Off during a rotation stops that run. For older
firmware the web app saves a rotation as its individual on-periods (about 50
per plug fit) and converts in either direction when the controller's
firmware version changes. A rotation too big for older firmware is switched
off until the controller is updated.

After a plug is switched on (other than by a rotation), firmware 1.2 sends a
second report about a minute later so the app shows the load's real draw.

## Updating the firmware from a phone

From firmware 1.2: join the controller's Wi-Fi, open
`http://192.168.4.1/update`, pick `firmware.bin`, enter the update PIN (in
`secrets/credentials.txt`) and tap Install. Build the file with
`cd firmware && pio run`; it is `firmware/.pio/build/t-a7670/firmware.bin`.
It contains the owner keys and Wi-Fi password, so send it privately and never
commit or publish it.

A new firmware is on trial until it has run 2 minutes with the cell link up
(or 10 minutes without). If it crashes or hangs before that, the bootloader
starts the previous firmware again by itself. The page also has a button to
switch back to the previous firmware.

## Updating over a phone hotspot (staged updates)

From firmware 1.2 the controller can fetch an update itself, with no laptop
and no SIM data:

1. Put your hotspot(s) in `secrets/hotspots.json` (git-ignored):
   `[["My iPhone", "hotspot-password"]]`.
2. Run `tools/publish_fw.py`. It builds, encrypts the build with `FW_KEY`
   (so the owner keys inside stay private), commits it to `docs/fw/`, waits
   for GitHub Pages to serve it, then flags it on the broker (a sealed,
   retained message with the version, URL and hotspot list).
3. The controller gets the flag over the cell link (a few hundred bytes) and
   only then starts scanning for the hotspot, every 2 minutes. The app's
   device panel says an update is waiting and which hotspot it wants.
4. Turn the hotspot on near the controller. It joins, downloads (~1 MB of the
   phone's data), checks the AES-GCM tag (anything that isn't our build is
   refused), installs and restarts. Plugs drop off its Wi-Fi for a minute or
   two because its Wi-Fi follows the hotspot's channel; their own timers keep
   running.

The new firmware is on trial as above. If it rolls back, the controller won't
try that version again and sends an alert. `--notice-only` re-sends the flag
(e.g. after editing hotspots) and `--clear` withdraws it.

## Alerts (ntfy)

Subscribe to the topic in `secrets/credentials.txt` in the ntfy app (server
ntfy.sh). The controller sends (plain HTTP, ~1.5 KB each):

- a plug on for 12 hours straight, and every 12 hours after
- a plug not answering for 30 minutes, and when it's back
- a plug that lost power (a Kasa is switched off when it comes back)
- a command a plug didn't take
- data saver on, data limit reached
- controller started (power up), crashed or hung, firmware changed or an
  update failed

The hourly GitHub Action adds "Controller offline" when no status has changed
for 7 hours (the controller can't say that itself), and "back" afterwards. It
needs the `NTFY_TOPIC` Actions secret.

The app also shows each owner the other plugs' on/off state, as a hint.

## Data use history

Each finished day (local time) the controller files its data use by kind into the
plug history feed (one small batch per owner). The device panel's "Data use,
past days" lists them.

## Expected data use

The 1NCE path drops idle TCP connections after 5.5–6 minutes (measured:
330 s idle survived, 360 s did not). The modem's own TCP keep-alive
(`AT+CTCPKA`, every 5 min) holds the connection open with a bare probe and
ACK, which is cheaper than an MQTT ping; MQTT pings run hourly as a backstop.

| Item | Per day |
| --- | --- |
| TCP keep-alive probes (288/day, ~100 B each) | ~29 KB |
| Hourly MQTT ping | ~4 KB |
| Heartbeat status (2 owners, every 6 h) | ~3.5 KB |
| Each command or settings change + reply | ~1 KB |
| Reconnect after a dropped session (persistent session, no re-download) | <1 KB |
| Plug history (per plug; 0.5 KB idle, ~25 KB if a heater cycles every 10 s all day) | 1–5 KB |

Roughly 35–40 KB/day idle, about 14 MB a year or ~140 MB over 10 years. The
1NCE portal (SIM quota) shows the real figure.

## Setup

1. Generate keys and passwords (writes `firmware/include/secrets.h` and
   `secrets/credentials.txt`, both git-ignored):

   ```bash
   tools/make_secrets.py --owner C-GMEH --owner C-FTBV \
     --plug "D84489C1EB5C:C-GMEH:C-GMEH plug" --plug "ACEBE6F17C50:C-FTBV:C-FTBV plug" \
     --kasa D84489C1EB5C
   ```

   `--kasa MAC` marks a plug as a Kasa plug (default is Shelly).
   Add `--password C-GMEH=...` to choose a password instead of a random one.
   Changing passwords or plug ownership means re-running this and reflashing.
   The board's Wi-Fi credentials are kept, so plugs stay connected; saved
   schedules reset because they belonged to the old logins. Afterwards run
   `tools/clear_topics.py secrets/secrets.prev.h` to delete the old logins'
   messages from the broker.

2. Flash: `cd firmware && pio run -t upload`.

3. Plug in factory-fresh (or factory-reset) plugs listed in
   `--plug`. The controller finds their setup Wi-Fi and moves them onto its
   own network within a few minutes. Only listed MACs are touched.

4. Open the web app and sign in with a username/password from
   `secrets/credentials.txt`.

To factory-reset a Shelly Plug US Gen4, hold its button for about 10 s.

Kasa plugs (tested: HS103 hardware 5.0, firmware 1.0.13) are controlled with
TP-Link's old local protocol on port 9999. Newer Kasa firmware that dropped it
(e.g. HS103 1.1.3) won't work, so never set a plug up in the Kasa app with
internet access. To reset one, hold its button for about 10 s until the light
blinks amber and blue. Differences from a Shelly: no power readings, a DHCP
address the board finds by MAC, and the max-on limit runs on the plug's own
countdown, which needs its clock set. The board sets the clock whenever the
plug restarts, and also switches the plug off then, since Kasa plugs come
back on after a power cut.

## Plug history

Firmware 1.1 polls each plug every 2 s over the local Wi-Fi and records only
changes (drawing starts/stops, power moves >10% and >5 W, relay on/off, plug
unreachable), so a steady load costs nothing and rapid cycling shows every
cycle to the second. Each plug's changes go out about hourly (every 6 h if
nothing happened) as one sealed batch to the retained topic
`plugctl/<tid>/h/<seq>`, once.

The GitHub Action `.github/workflows/history.yml` runs hourly. It files new
batches, still sealed, into `history/<tid>/<YYYY-MM>.txt` on the `history`
branch, clears them from the broker, and asks the controller for any missing
seq on `plugctl/<tid>/hr`. The controller keeps ~48 KB of recent batches for
that. The Action holds only the per-owner history keys (GitHub secret
`HISTORY_KEYS`, value in `secrets/history_keys.json`): they authenticate
resend requests but cannot read the batches. The web app's History page
(plug card → History) reads the files from GitHub plus any batches still on
the broker, so viewing history uses no SIM data.

Kasa plugs have no meter: their history shows relay on/off only.

GitHub pauses scheduled workflows in public repos after 60 days without
repository activity. The Action commits every run, which should count; if it
is ever paused, re-enable it under Actions. The controller resends what the
collector reports missing, up to its backlog.

Tests: `c++ -std=c++17 -I firmware/src tools/test_histlog.cpp -o /tmp/t && /tmp/t`
and the same for `tools/test_sched.cpp` (rotation timing).

## Layout

- `firmware/`: PlatformIO project for the LilyGo T-A7670G (ESP32)
  - `src/main.cpp`: plugs, schedules, commands, status, GPS, on-site page
  - `src/link.cpp`: modem, MQTT session, data meter and caps
  - `src/shelly.cpp`: Shelly Gen2+ RPC and provisioning
  - `src/kasa.cpp`: Kasa local protocol (port 9999) and provisioning
  - `src/histlog.h`, `src/history.cpp`: plug history change log and batches
  - `src/sched.h`: rotation timing
  - `src/fwupdate.cpp`: firmware update page and trial/rollback
  - `src/fwfetch.cpp`: staged updates over a phone hotspot
  - `src/crypto.cpp`: AES-GCM message sealing
  - `lib/`: LilyGo's TinyGSM fork and PubSubClient
- `docs/`: the web app (served by GitHub Pages)
- `tools/make_secrets.py`: key and password generator
- `tools/collect_history.py`: the history collector run by the GitHub Action
  (also sends the "controller offline" alert)
- `tools/publish_fw.py`: stage a firmware update for the hotspot updater

## Changing the broker

`broker.hivemq.com` is a free public broker. To use a private one, change
`MQTT_HOST`/`MQTT_PORT` in `firmware/include/board.h` and `BROKER_WS` in
`docs/app.js`.

## Shelly diagnostics and optional temperature probe (1.4)

History compares the Shelly's cumulative Wh change with the integral of
the power trace for each complete overlapping batch. A missing watt reading
holds the previous chart value and increments a diagnostic instead of
recording a false zero. Counter decreases invalidate the batch delta.
The counters share the Shelly's metering hardware, so agreement alone
cannot verify heat delivery.

- The optional batch field `m` contains start and end Wh, their signed
  offsets in seconds from the batch boundaries, good poll count and maximum
  gap between good polls in seconds. Six optional counts follow for failed
  polls, missing watts, missing Wh, counter drops, current ≥0.1 A at ≤3 W
  and polls with device errors. Wh values are rounded to whole units.
- Field `z` is base64 of little-endian records (uint16 seconds from batch
  start, int16 tenths °C or -32768, int32 cumulative Wh or -1). Samples
  follow successful Shelly polls about every five minutes on and every
  30 minutes off with a probe. No extra periodic MQTT topic is needed.
  Twelve samples add 128 base64 characters plus roughly 40 bytes for
  fields and a normal meter summary. The existing packet size limit
  can split busy batches earlier.
- The XIAO ESP32-S3 in `sensor/` uses a DS18B20 on D10 (GPIO9). Build with
  `pio run -d sensor` after generating the controller Wi-Fi settings.
  Upload with `pio run -d sensor -t upload --upload-port PORT`. The sensor
  joins the private AP and sends local UDP readings about every two seconds to
  the gateway on port 41827. There is no offline storage on the sensor.
- To pair, create ignored `firmware/include/probe_config.h` before building
  the controller. Define `PROBE_ID` as the sensor's ESP.getEfuseMac()
  integer (reverse the six printed MAC bytes, prefix 0x, suffix ULL) and
  `PROBE_PLUG` as the quoted uppercase plug MAC without separators.
  The ID filters local readings and does not authenticate them. Temperature
  is informational only and never controls the relay. Readings expire after
  30 seconds. Refresh the app to see the latest probe value on the plug card.

Run `node tools/test_meter.js` and
`c++ -std=c++17 -I firmware/src tools/test_meter.cpp -o /tmp/test_meter && /tmp/test_meter`.

## Live power and temperature (1.5)

Open History on a Shelly plug and select **Watch live · 5 min**. The controller
sends groups of timestamped readings about every ten seconds over the owner's
encrypted, non-retained `l` topic. Each group has a session ID, base Unix
time and rows of [seconds, watts, relay] or [seconds, tenths °C]. The app
requests a session with a non-retained watch message on `x`. Stop, leaving
History or hiding the tab requests an early end. The controller stops after
five minutes even if the browser disconnects. Data saver disables this feed.
Budget roughly 10 KB for five minutes. The stream never changes the relay.

## Temperature history (1.6)

The probe sends over local Wi-Fi every two seconds. While the relay is on,
the controller saves readings at receipt time even while the thermostat
has stopped drawing. While off it saves one reading every five minutes.
The existing cumulative meter checkpoints are separate. Watching is optional.

History plots watts and °C with separate scales and a shared time axis.
Zoom to 15 minutes to see individual cycles. Heat cycles lists the nearest
temperature within three seconds of each observed transition. Missing
samples, clipped boundaries and unknown transitions show a dash. Temperature
is measured at the probe, which may lag the heater's internal thermostat.

The optional tr2 field stores base64 of the delta stream in trace.h.
An unchanged run of 64 two-second readings fits in one byte. Small changes
at two-second intervals use about half a byte per reading. Timing variations
and large changes cost more. A simulated hour of changing readings used
about 1.2 KB after base64, or 2.4 KB with alternating one- and three-second
gaps, before message overhead. A steady off day at five-minute intervals
adds roughly 0.8 KB of trace data. Batches can close early at the size
limit. The app also reads the earlier 1.5 tr format.
