# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

## [0.1.3] - 2026-12-31

### Fixed

- A short failure of the Poznań feed empties the devices and loses events less often. They show 999
  after about 3 minutes, three failed reads in a row at least; it was after three failed reads, one
  minute when the refresh interval is 30 seconds. "Departure approaching" forgets the thresholds crossed
  meanwhile only after 5 minutes without a good read.
- States that Gladys does not accept, for instance while it restarts, no longer count as a failure of
  the source.

## [0.1.2] - 2026-12-31

### Fixed

- The lines and directions given with a stop, by the stop search and in the suggestions, could be missing
  or incomplete next to a busy stop, for instance at BUDZ01 (Budziszyńska): Transitous also answered for
  the stops around it, whose departures filled the list. Only the stop itself is asked now. The
  departure times of your devices come from the real time and do not change; the number of requests does
  not either.

### Security

- `ws` 8.23.4 in the lock (GHSA-8862-65x6-997w and GHSA-25qv-j4h4-x525, denial of service;
  dependency of the integration SDK).

## [0.1.1] - 2026-12-31

### Added

- First version, derived from gladys-krakow-transit.
- Next departures of every Poznań bus and tram stop pole, in real time,
  without any key or account: the time of the timetable plus the delay of the
  open GTFS-Realtime TripUpdates, read once a minute by default (30 s at
  least). A trip the feed does not follow shows its timetable time ("~"). Of two
  vehicles announced on one trip, the one that stands still is left out. A
  vehicle that waits for its departure leaves at its scheduled time, wherever the
  feed puts it on the line.
- The timetable of the day, read at run time from the open archives (the ones
  covering the service days around now), kept in `/data`, looked for again
  every 3 hours at most.
- The closest stops suggested from the house location; stop search by name
  (Polish letters optional) or code, in the stop list shipped with the image.
- Attribution of the data ("Source: ZTM Poznań", with the publication date of
  the timetable in use, or of the stop list before any timetable is read) in
  every state of the status line, and in the docs.
- Dashboard widget, scene trigger and scene action. The trigger counts the
  vehicles tracked live; an option of the trigger adds the scheduled departures
  ("~"), which may be canceled ones. Both tell the scene whether the time is
  tracked or scheduled. A run starts a scene once per number of minutes, never
  once it has left.
- A pause per source after a 429, a 5xx, a feed taken off the server or no
  answer (1 minute doubling up to 6 hours, `Retry-After` kept), saved in
  `/data`; bounded response bodies; a feed older than 10 minutes, empty or
  unreadable is said as such, never as "no departure".

[Unreleased]: https://github.com/LM1LC3N7/gladys-poznan-transit/compare/v0.1.3...HEAD
[0.1.3]: https://github.com/LM1LC3N7/gladys-poznan-transit/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/LM1LC3N7/gladys-poznan-transit/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/LM1LC3N7/gladys-poznan-transit/releases/tag/v0.1.1
