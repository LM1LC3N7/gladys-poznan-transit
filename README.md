# Poznań Transit for Gladys

External integration for [Gladys Assistant](https://gladysassistant.com) that
brings the public transport of Poznań (Poland) into your smart home, from the
open GTFS and GTFS-Realtime data of the city: the **next bus and tram
departures in real time** for every stop pole.

**Nothing to configure, no key, no account:** the integration reads the
location of the house from Gladys and offers the closest stops in the
Discover tab, named the way people know them ("Poznań – Rondo Kaponiera
RKAP45", with the direction of its lines).

**Unofficial**: not affiliated with, nor endorsed by, the City of Poznań,
Zarząd Transportu Miejskiego w Poznaniu (ZTM) or MPK Poznań. ZTM, MPK and
their logos are or may be names and trademarks of their owners; no logo is
used, and these names name nothing the integration shows (store entry,
devices, widgets, messages): they only name the source of the data. The
integration has nothing to do with PEKA cards or accounts.

**Data**: Source: ZTM Poznań, under the
[terms of its open data](https://www.ztm.poznan.pl/otwarte-dane/dla-deweloperow/).
The data are processed: the times shown are computed by this integration, and
its status line gives, in every state, the source and the publication date of
the timetable in use (of the stop list until a timetable is read).

User documentation: [français](docs/fr.md) · [English](docs/en.md).

## What you get in Gladys

| Kind                  | Content                                                   |
| --------------------- | --------------------------------------------------------- |
| Devices               | one per stop pole (minutes to wait, line, summary)        |
| Dashboard widget      | departures board                                          |
| Scene trigger         | departure approaching (1–15 min, tracked live by default) |
| Scene action          | read the next departures of a stop                        |
| Configuration buttons | find a stop by name                                       |

Requires Gladys **5.3.0** or later.

## How it works

- **The real-time feed gives delays, not times.** The GTFS-Realtime
  TripUpdates of Poznań carry, for each running trip, one delay and the
  sequence number of one stop: no time, no stop id. A departure is the time of
  the timetable plus that delay, so the integration reads the timetable of the
  day itself.
- **Timetable of the day** (`src/api/timetable.js`): the open data page lists
  one archive per period of a few days (about 10 MB each). The integration
  picks the archives that cover yesterday's service day, today and tomorrow,
  reads them as a stream and keeps only the watched stops in memory. The
  archives are kept in `/data`; the list is read every 3 hours at most, or an
  hour after the last try when the feed runs trips the timetable does not know.
- **Departures** (`src/api/realtime.js`): one read of the TripUpdates per
  interval (60 s by default, 30 s at least) whatever the number of stops. The
  delay of a trip applies to the stops ahead of it. A trip that is not in the
  feed keeps its timetable time, shown as scheduled ("~"); the feed never marks
  a trip as canceled, so such a time may be the one of a canceled trip. Until its
  trip is due to start, a vehicle counts as being at the first stop, wherever the
  feed puts it. Still there after that, it leaves "now" at the earliest; over an hour
  late, it is taken off: almost always a vehicle that does not run the trip. With
  two vehicles on one trip, a stop takes the most advanced of those that have not
  passed it, then the next one once the time of the first is over; the one that
  stands still while the other goes on is left out until the other leaves the trip
  (`src/api/vehicles.js`).
- **Scenes** (`src/scenes/triggers.js`): the trigger only counts the vehicles
  tracked live, unless the scene asks for the scheduled ones ("~") too, and the
  scenes are told which one it is. A run fires once per number of minutes.
- **The stop table** (`gtfs/stops.json`, `gtfs/routes.json`) is generated from
  the static archives (the last ordinary period and every later one, merged) by
  `npm run update-stops` and ships with the image. It
  answers the stop search and the "near my home" suggestions without any
  request.
- **Directions and stop descriptions**: [Transitous](https://transitous.org/sources/).
- **Never a false "no departure"**: an error, an empty answer, a web page, a
  feed older than 10 minutes or a timetable not read yet is a failed read, said
  as such. At night, a fresh feed without any trip is normal.
- **Politeness**: a User-Agent naming the integration, bounded bodies, and a
  pause per source after a 429, a 5xx, a 404/410 of the feed or no answer (1
  minute doubling up to 6 hours, `Retry-After` kept), saved in
  `/data/pauses.json`.

There is no network status: Poznań publishes no service alerts feed.

## Development

```bash
npm install
npm test               # node --test, no network access
npm run lint           # ESLint
npm run format:check   # Prettier, as the CI runs it
npm run update-stops   # regenerate gtfs/ from the static archives
node scripts/mutants.mjs   # the mutants of scripts/mutants.json, each must fail a test
node scripts/feed-age.mjs  # measure the freshness of the feed (bounded, see TODO.md)
npx github:GladysAssistant/integration-store .   # store admission checks
```

The project follows the official
[integration template](https://github.com/GladysAssistant/integration-template-js):
Node 22+, ES modules, the Gladys SDK as the only runtime dependency, a Docker
image published to GHCR by the Release workflow. It shares its code with
[gladys-krakow-transit](https://github.com/LM1LC3N7/gladys-krakow-transit) and
the other networks of the family: the network lives in `src/network.js`. See
[CLAUDE.md](CLAUDE.md) for the architecture and the conventions.

### Publishing a version

1. In GitHub: **Actions → Release → Run workflow**. It bumps the version
   everywhere, rolls the changelog, tags, builds the multi-arch image
   (`linux/amd64`, `linux/arm64`) and creates the GitHub Release.
2. The first time only: make the GHCR package **public**
   (`github.com/LM1LC3N7/gladys-poznan-transit/pkgs/container/gladys-poznan-transit`
   → Package settings → Change visibility). The store refuses an image it
   cannot pull.
3. Add the topic `gladys-assistant-integration` to the repository: the store
   indexer picks the integration up within the hour.

## Data and licences

- Stop list, timetables and real time: Source: ZTM Poznań, published on
  <https://www.ztm.poznan.pl/otwarte-dane/dla-deweloperow/> and reused under
  the terms of that page. Changes made: the stop list keeps the codes, names,
  positions and ids of the stop poles, and the short names of the lines; the
  departure times are computed from the timetable and the delays of the feed.
  Provided "as is", without warranty; no endorsement implied.
- ZTM and MPK are or may be names and trademarks of their owners; this
  integration is unofficial, not affiliated with nor endorsed by them.
- Directions and stop descriptions: [Transitous](https://transitous.org/sources/)
  (free community service; the integration sends a User-Agent naming it and
  caches every description for a day).
- Code: Apache License 2.0. Parts of `src/devices/` are adapted from
  [prohand/gladys-transport-commun-lyonnais](https://github.com/prohand/gladys-transport-commun-lyonnais)
  (Apache-2.0), see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
