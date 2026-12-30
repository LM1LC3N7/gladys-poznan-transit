# CLAUDE.md

Guidance for Claude Code (and any other contributor) working in this repository.

## What this project is

An **external Gladys Assistant integration** for the public transport of
Poznań (Poland): the buses and the trams. It runs as a Docker container next to
a Gladys instance, talks to Gladys through the official SDK
(`@gladysassistant/integration-sdk`), and publishes **read-only** devices: one
per watched stop pole.

Unofficial: not affiliated with nor endorsed by the City of Poznań, ZTM or MPK
Poznań. Data: the static GTFS (shipped as a stop table in `gtfs/`, and read at
run time for the timetable), the GTFS-Realtime TripUpdates (keyless), with the
attribution "Source: ZTM Poznań", the publication date of the timetable and
the mention that the times are computed (docs, notices, status line), and
Transitous (directions, stop descriptions). **No key anywhere. No logo (the
terms forbid it), and ZTM, MPK, PEKA name nothing the integration shows**
(store name "Poznań Transit", device prefix "Poznań – ", messages say "Poznań
GTFS"). A test locks it.

**The feed gives delays, not times.** An update of the TripUpdates is a
trip_id, one `stop_sequence` and one `delay`: no stop_id, no time. So
`src/api/timetable.js` reads the timetable of the day and
`src/api/realtime.js` adds the delay. A timetable that is missing, not read
yet or damaged is an **error with a message**, never an empty board: "no
departure" is only said by a timetable that was read and a feed that is fresh.

**Design goal: usable by somebody who is not technical.** Nothing to type to
start: the house location (`location: true`) gives the suggested stops, there
is no key, and the connection status line (`src/status.js`) says what to do
next. Keep it that way: every new setting needs a default that works, and
every failure a message that says what to do.

**Sister integrations.** `gladys-krakow-transit` (the base of this one) and
the others derived from `gladys-stm` share this code base. Everything that
names the network lives in `src/network.js`, its data in `gtfs/`, its texts in
the manifest and the docs. New here: `src/api/timetable.js` (the archives of
the day at run time, delays matched by trip and sequence). Gone from the base:
the network status (no alerts feed), the groups, the tram route table, the
bike share.

## Commands

```bash
npm ci
npm test               # node --test --test-timeout=60000, no network access
npm run lint           # eslint
npm run format         # prettier --write .
npm run format:check   # what CI checks
npm run update-stops   # regenerate gtfs/ from a static archive (network)
node scripts/mutants.mjs   # mutants of scripts/mutants.json: each must fail the suite
node scripts/feed-age.mjs  # freshness of the feed, bounded (network)
npx github:GladysAssistant/integration-store .   # store admission checks
```

Run `npm test`, `npm run lint` and `npm run format:check` before every commit:
CI (`.github/workflows/ci.yml`) runs the three. The CI minutes are counted:
batch the pushes (one push a day at most, unless asked otherwise).

## Layout

```
index.js                      builds the SDK object, starts src/app.js
src/app.js                    SDK wiring: handlers, lifecycle, status (tested on a fake Gladys)
src/network.js                the network: operator, feeds, addresses, attribution
src/config.js                 defaults, type coercion, watch-list mini-syntax, request estimate
src/configLoader.js           getConfig() on `connected`, tried again until it answers
src/api/http.js               fetch with timeout, User-Agent, pause per source (/data), bounded bodies
src/api/stops.js              the stop table (gtfs/): search, nearby, route labels
src/api/gtfsRealtime.js       minimal GTFS-Realtime decoder (TripUpdates: trip, vehicle, sequence, delay)
src/api/realtime.js           the TripUpdates feed, its cache, the board: timetable + delays
src/api/vehicles.js           two vehicles on a trip: the one that stands still is left out
src/api/timetable.js          the archives of the days around now: list, download, /data, tables
src/api/gtfsZip.js            bounded ZIP + CSV reader, whole or as a stream
src/api/transitous.js         Transitous: directions and descriptions of a stop
src/status.js                 the connection status line: what the user must do next
src/devices/index.js          device registry (typed + suggested + created) + manifest actions
src/devices/suggestions.js    the stops closest to the house
src/devices/stop.js           one device per watched stop
src/devices/pollSchedule.js   drops the poll ticks inside the configured interval
src/devices/stateCache.js     drops the states that did not move since the last read
src/devices/publish.js        publishes only to the features the created device has
src/devices/readings.js       last reading per device, shared with the widgets
src/devices/refreshLoop.js    the container's own ticker over the created devices
src/devices/outage.js         reads failing in a row: unknown states once, status line
src/scenes/triggers.js        scene events, computed from the consecutive polls of a device
src/scenes/actions.js         scene actions: a fresh read handed to the scene
src/widgets/index.js          dashboard widget
scripts/update-stops.mjs      generates gtfs/ from a static archive (no dependency)
scripts/feed-age.mjs          measures the freshness of the feed, for a bounded time
gtfs/                         the stop table, shipped with the image
test/                         node:test suites; helpers: fake SDK, fetch stub, GTFS and GTFS-RT encoders
docs/en.md, docs/fr.md        user documentation (re-hosted by Gladys)
gladys-assistant-integration.json   the store manifest
```

Keep the separation: `index.js` holds no transit logic, `src/api/` only reads
the sources, `src/devices/` only turns a reading into features, `src/scenes/`
and `src/widgets/` only turn a blueprint's `read` into events, outputs and
cards.

## Data sources: what is known and how

- **List of archives**: `www.ztm.poznan.pl/otwarte-dane/gtfsfiles/`, an HTML
  page (300 KB, 493 rows on 2026-12-24) with the name (`<first day>_<last
day>.zip`), the size and the publication time of every archive still offered.
  Periods overlap: the archive that starts last among those covering a day
  wins, then the last published. No ETag, no Last-Modified.
- **Archives**: `/pl/dla-deweloperow/getGTFSFile/?file=<name>`, 1 to 12 MB,
  `stop_times.txt` up to 1.2 million rows. **An unknown name answers 200 with
  another archive**: the `Content-Disposition` and `calendar.txt` are checked.
  Times run to 30:32; `calendar_dates.txt` is empty; `pickup_type` 1 at the
  last stop of a trip, 3 on demand. trip_ids are numbered anew by every
  archive; `stop_code` is stable (2023 to 2026), a
  `stop_id` nearly (two poles numbered anew on 2027-01-01).
- **By day** (2026-12-30, 12 reads over 9 minutes, 501 trips): header 23 to
  32 s old; after the first stop, half of the delays under 45 s, 1 % over
  10 minutes. Read again every 30 s for 35 minutes the same day (71 reads):
  at sequence 0, every vehicle left under 5 minutes late (338 departures seen,
  the delay moving by -29 to +8 s in 90 % of them); one single report of 42
  minutes, gone at the next read; the rest over 4 h 30 (a vehicle left on a
  past trip). So the bound is an hour there too.
- **Two entities may share a trip_id** (26 of 26 reads, then 14 of 71, on
  2026-12-30), in an order that changes between reads; often one of the two has stopped reporting.
  `delayAt` takes the most advanced vehicle that has not passed the stop, then
  the next one once the time of the first is over. **The second one may only wait
  to take over further along the line** (route 811, same day: one bus to the 20th
  stop, another one from there, on the trip from the start). Parked, the feed
  gave it sequence 0, 1, 17, 0, then 17, so no sequence tells it apart; only the
  other one going on does (`src/api/vehicles.js`, read after read). A vehicle that
  drives has its delay changed by 79 s at most between two reads in 99 % of the
  cases (5,575 seen); the parked one jumped by 22 minutes.
- **No trip is ever marked CANCELED** (501 of 501 SCHEDULED, 2026-12-30): a
  canceled trip is only missing from the feed, like one not started yet: **never
  start a scene on a scheduled time by default**.
- **Night buses written twice** around a holiday (seen on 2026-12-24 and 25):
  27:00 of a day and 3:00 of the next. `boardFromFeed` keeps one: same route,
  headsign and instant on two service days. The feed names trips of both days:
  `runId` is the same for the two copies, `tripId` is not.
- **Real time**: `/pl/dla-deweloperow/getGtfsRtFile?file=trip_updates.pb`,
  rebuilt every few seconds (400 bytes at night, 34 KB by day). One
  `stop_time_update` per trip with `stop_sequence` (from 0) and
  `arrival.delay`. The sequence is the one of the NEXT stop: 20 reads over 9
  minutes (night of 2026-12-24, 5 trips) saw timetable + delay count down to
  about now, then the sequence move on, the same as in `vehicle_positions.pb`.
  At sequence 0 the delay is the time since the scheduled start and grows while
  the vehicle waits (over five hours seen); hence the bound of an hour, the same
  at every sequence so that a vehicle leaving late does not jump.
- **The sequence of a vehicle that waits for its departure is not its place**
  (2026-12-30): one trip in 20 is announced at 1, 10, 17 or 24 before its start,
  for up to 43 minutes, and most of those that leave late at 1. What
  tells it is the delay, which is then the time gone by since the scheduled start,
  below 0 before it. `delayAt` looks at the clock and at the delay before it
  believes a sequence.
- **No alerts feed.** `vehicle_positions.pb` exists and is not read.
- **Transitous**: ids are `pl-Poznań_<stop_id>`. Usage policy: open-source
  non-commercial, User-Agent with a contact, stay light: keep the caches.
- **Politeness** (`src/api/http.js`): every request names the integration;
  a 429, a 5xx or no answer pauses that source (origin + path) for 1 minute
  doubling to 6 hours, never shorter than `Retry-After` (capped at 6 h);
  pauses run on the monotonic clock and are saved in `/data/pauses.json`
  dated on the wall clock. The timetable has its own waits on top (2, 5, 15,
  60 min).

## Conventions

- ES modules, Node >= 22, no runtime dependency besides the SDK. Do not add
  one without a strong reason (the 256 MB sandbox is why the GTFS-RT decoder is
  hand-written).
- Prettier decides formatting; ESLint decides the rest.
- Comments explain **why**, in full sentences, in English.
- Every user-visible string in the manifest, actions and widgets is bilingual
  (`{ en, fr }`); text features follow the `language` setting.
- **External ids, feature keys, manifest keys are forever**: Gladys keys the
  devices, their history, the scenes and the dashboards on them.
- **Features follow the core model.** Every feature has a numeric `min` and
  `max` (0/0 for text, `src/devices/featureRange.js`), `read_only` and
  `has_feedback`: Gladys answers HTTP 422 otherwise
  (`test/helpers/coreFeature.js` checks every device kind). Every device
  carries `poll_frequency` and `should_poll: true`: Gladys 5.3 polls them,
  and `src/devices/refreshLoop.js` covers the devices created before.
- **Created devices** are rebuilt from their params (`stop_code`, `routes`): never rename those params.
- **Versions belong to the Release workflow**: never edit `version` in
  `package.json` / the manifest, nor the `docker_image` tag, by hand.
- **Changelog**: every user-visible change adds a line under
  `## [Unreleased]` in `CHANGELOG.md`.
- **Never commit a personal stop**: use network landmarks in examples and
  tests (Rondo Kaponiera: RKAP71 = 1769, RKAP45 = 3282, trams 12 and 14;
  Poznań Główny: POGL42 = 1714).
- Tests never touch the network: `test/helpers/stubFetch.js` routes `fetch`.
  They do read the real `gtfs/` table: a regeneration that drops a landmark
  shows there.

## Roadmap ideas

- Vehicle positions (`vehicle_positions.pb`), if a "where is my tram" feature
  is wanted.
- Screenshots in the user documentation.
