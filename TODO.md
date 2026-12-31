# TODO

## Decisions

- **Outage** (2026-12-31, from gladys-edmonton-transit): 3 failed reads in a row
  and 170 s since the first; the approaches are forgotten after 5 min of
  failures. The pauses of `src/api/http.js` (1, 2, 4… min after a 429 or a 5xx)
  make a failure of 4 min last about 7 min here: some thresholds are still lost
  then.
- **Version 0.1.0** set by hand in package.json, the lock, the manifest and
  `docker_image` (first release; the Release workflow takes over after). No
  test pins it. SDK `^0.16.1`.
- **Access and terms re-read 2026-12-24**
  (<https://www.ztm.poznan.pl/otwarte-dane/dla-deweloperow/>): free, no key,
  no account, no request to send. Duties: cite the source, the date of the last
  update of the data, and the fact that they were processed. The logos of the
  City and of ZTM are forbidden, and nothing may touch PEKA accounts. No
  indemnity clause: the page says the user of the data answers for the use made
  of them. ZTM may block an access or change a format without notice. The PDF
  of the rules ("Zasady korzystania") and the one of the GTFS format, read on
  2026-12-30, say the same as the page and add no duty.
- **Attribution** "Source: ZTM Poznań, timetable published on {date}, times
  computed by this integration." at the end of every state of the status line
  (`credited` in `src/status.js`), dated by the archive in use, or by the stop
  list ("published" in `gtfs/`) until an archive is read. The line is sent again
  once each time that date changes: first read, `/data` read after a restart,
  archive replaced, midnight (`setTimetableListener`, and the refresh loop).
  README, docs and notices link the terms (locked by `test/stops.test.js`).
- **No logo, no brand as a shown name**: forbidden by the terms. Store name
  "Poznań Transit" (14 characters), device prefix "Poznań – ",
  `NETWORK.operator` "Poznań GTFS"; `test/manifest.test.js` forbids ZTM, MPK
  and PEKA in the manifest. The cover is the sisters' generated card.
- **Base**: gladys-krakow-transit (published, reviewed). Kept as is: `http.js`,
  `configLoader.js`, `outage.js`, the poll schedule, the state cache, the
  tests of the guards. Removed, not left unused: groups, tram route table,
  network status, bike share.
- **The timetable is read at run time** (`src/api/timetable.js`): the feed
  gives a delay and a sequence number only, and the archives change every few
  days with new trip_ids. Shipping the timetable in the image would be wrong
  within a week. Cost measured: two archives read in 3.5 s from cold, 151 MB of
  memory at the peak.
- **Archive of a day**: the one that starts last among those covering the day,
  then the last published. It must carry the name asked for (an unknown name
  answers 200 with another archive) and its calendar must cover its period.
- **List every 3 hours at most**; an hour after a list that leaves a day
  uncovered, or when more than half of the trips of the feed (20 at least) are
  unknown; 2, 5, 15, then 60 minutes after a failure. The attempt is written to
  `/data` before the request, so a restart loop downloads nothing; `/data`
  unreadable or full: nothing asked in the first 10 minutes of a run.
- **A delay applies to the stops ahead** of the sequence of the update; a stop
  behind it is gone. More than 15 minutes early, the trip shows its timetable time.
- **Until its trip is due to start, a vehicle is at the first stop** (`delayAt`),
  whatever sequence the feed gives (review r4). Seen on 2026-12-30 (67 reads):
  44 trips of 739 announced further on over a minute before their start, 30 of them
  at 1, the others between 7 and 35, with the delay of the first stop (-600 s ten
  minutes before). Believed, that delay showed the stops ahead up to 15
  minutes early, "tracked live", and took the ones behind off the board. The hour
  is compared with the date of the feed, half a minute to two minutes behind our
  clock.
  - One that really leaves early shows its scheduled time until the hour. Seen: 86 s
    early at most, for one read; of 731 vehicles past their first stop within 4
    minutes after the hour, 5 were over a minute early.
  - After the hour, the feed may go on: at 13 for a bus 5 minutes late, at 1 for
    most late ones. The stops behind stay on the board, "0 min" at the first one,
    while the delay is within 30 s of the time gone by since the start. Only for a
    vehicle alone on its trip: the one that waits further along the line
    (`src/api/vehicles.js`) has the same delay.
  - Not handled: a vehicle that stops reporting before its hour (seen once, -626 s
    for 10 minutes; another one had taken the trip over). Still in the feed after
    the hour, it would show the trip as early as that.
- **Held at the first stop**: the vehicle leaves now at the
  earliest, so its delay is the time gone by since the scheduled start (the
  first row of the trip in the archive), at most 2 minutes more than its last
  report. Shown up to an hour (`MAX_DELAY_SECONDS`), the same bound as on the
  road: no jump when it leaves, no scene while it stays. Seen on 2026-12-30 (71
  reads, 338 departures): under 5 minutes late at the first stop, or over
  4 h 30 (a vehicle left on a past trip); one lone report of 42 minutes. An hour
  leaves out the strays, and a real delay that long with them (none seen). Over an hour, the trip is taken off, never shown at its timetable time.
- **Two vehicles on a trip** (`delayAt`): the most advanced of those that have
  not passed the stop, then the less late at the same place; never the order of
  the feed, which changes from one read to the next. Taking the least advanced
  one everywhere would be wrong when it has stopped reporting (seen on
  2026-12-30: 210 s frozen at sequence 17 while the other went from 248 to 349 s
  at 21). When the time that one gives is over by 30 s, the next vehicle speaks
  (it may be the one frozen; simulated, not seen). `TripUpdate.timestamp` could
  tell which one is frozen: not read, never checked on such a trip.
- **The vehicle that stands still is left out** (`src/api/vehicles.js`). Seen on
  2026-12-30 on trip `1_6294210^C` (route 811), one read a minute: bus 8006 runs it
  to the stop 19, where bus 8054 waits, announced on the trip from the start, and
  goes on from there. Parked, 8054 read as sequence 0, 1, 17, 0, 17 with delays of
  902, 981, -338, -169, 1282, -43 s: a tracked bus "in 0 to 20 min" at the stops
  already served, and 5 minutes too early at the ones ahead. The rule of the
  review r3 (ignore the one at sequence 0 when another is on its way) was not
  kept: it misses the sequences 1 and 17, and would hide a bus held at the first
  stop behind the one that waits at 17.
  - Left out once the other went on twice since it last did (once is not enough:
    the parked one went from 0 to 1). So two or three reads at a departure, after a
    restart and after a saved configuration.
  - A step that changes the delay by over 5 minutes is not a drive: 5,575 steps
    seen, 79 s at most for 99 %, over 5 minutes three times, twice for the parked
    one.
  - 36 reads replayed on the 3,242 poles of the archive: only the boards of that
    trip changed.
  - The other one gone from the feed: this one counts from the place it had
    reached, for 10 minutes, then only once it goes on twice. A vehicle
    missing from a read, then back, is rare (4 times in 12,620).
- **Scenes wait for a vehicle tracked live** by default: a canceled trip counts
  down to 0 in "~". The `tracking` field ("live" or "all") is a select, not a
  checkbox: Gladys refuses a boolean in a trigger. It only compares for equality:
  a tracked crossing is sent twice, once per value, and the field is required (an
  empty one would match both). Same names and words as gladys-gdansk-transit.
- **One event per run, mark and `tracking` value**, never armed again. The run is
  `runId` (scheduled instant, route, headsign, rank among the ones alike), not
  the trip_id: a night bus written on two service days keeps it when the feed
  changes copy, and so does a run when a new archive numbers the trips anew.
  Known while the container runs: a restart, or a change of the configuration,
  forgets it. An answer of Gladys that is lost (`TimeoutError` of the SDK after
  15 s, connection cut) counts as sent. A refusal (`GladysApiError`), or a
  connection never made ("fetch failed" caused by ECONNREFUSED, ENOTFOUND,
  EAI_AGAIN, UND_ERR_CONNECT_TIMEOUT or any "connect" error): one more try, at the
  next read, for the lowest mark still true. A vehicle that has left fires nothing,
  the first time either: a wait that goes from 6 minutes to gone skips "5".
- **The route filter of the trigger** is compared letter by letter by Gladys, which
  gives the integration no say: "t7" never matches "T7". The field and the docs say
  so. The scene action reads the route itself and accepts both.
- **A run already under a mark when it becomes tracked** fires it then, late,
  if it was seen above the mark before (even in "~"). Once tracked, its
  scheduled time counts no more.
- **A trip that is not in the feed is "scheduled"** ("~"), not real time and
  not canceled: it has not started, or its vehicle does not report. The feed
  marks no trip as canceled, so a canceled one shows "~" too: said in the docs.
- **Feed older than 10 minutes** (`DEAD_FEED_SECONDS`), without a date, empty
  or unreadable: a failed read. A fresh feed without a trip (night) is normal.
  404 and 410 say that the feed is not published any more.
- **No network status**: no alerts feed on the open data page (checked
  2026-12-24).
- **Codes with a space or without a number** ("CZ I01", "MSCZL") are accepted
  as they are published.
- **Workflows**: the template's `.github/` is kept, nothing changed by hand.
- **No `keywords`** in the manifest; `countries: ["PL"]` with
  `gladys_version: ">=5.3.0"`.
- **Tests**: no real answer is committed; the fixtures are synthetic
  (`test/helpers/fixtures.js` builds the list, the archives and the feed).

## Open questions for Louis

- None.

## Next

- **`gi install` not done** (dev sandbox unstable on 2026-12-24, asked by the
  lot): install in a real Gladys and look at the devices, the widget and the
  scenes before the release.
- **Measure the feed one night** before the release:
  `node scripts/feed-age.mjs 270 60 > feed-age.csv`, started at 23:30 local
  time. The header must stay under 10 minutes when no bus runs. Seen fresh at
  01:50 and 02:22 local time on 2026-12-24 (26 s old, 4 trips), no more.
- See a change of archive in real life (the first one: 2026-12-25), and the
  days between two periods.
- `gtfs/` is regenerated by hand (`npm run update-stops`) before a release: it
  merges the last period of a week or more and every later archive. A pole
  missing from it is refused with a message (docs, "A stop pole that is not in
  the list").
- Mutants: run `node scripts/mutants.mjs` again after a change of a guard.

## Next patch

Next patch: when a relief vehicle is announced only as the first one finishes, the stops already served come back as live until it leaves (src/api/realtime.js:420, src/api/vehicles.js:84); set takesOver when another vehicle of the trip has already moved on; seen in simulation only

Next patch: say in the docs (EN, FR) that after an outage a threshold may start late, and advise {{minutes}} in the message
