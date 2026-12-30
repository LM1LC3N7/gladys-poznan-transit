# Third-party notices

Poznań Transit for Gladys (gladys-poznan-transit)
Copyright 2026 the gladys-poznan-transit contributors, Apache License 2.0
(see LICENSE).

## Code

This product includes software adapted from:

- gladys-transport-commun-lyonnais
  (https://github.com/prohand/gladys-transport-commun-lyonnais), licensed
  under the Apache License 2.0: src/devices/pollSchedule.js, stateCache.js,
  readings.js, featureRange.js, publish.js, refreshLoop.js, and the
  structure of index.js, src/devices/index.js, src/scenes/ and src/widgets/.
- integration-template-js
  (https://github.com/GladysAssistant/integration-template-js), licensed
  under the Apache License 2.0: the GitHub workflows, the release script, the
  Dockerfile and the lint configuration.
- gladys-krakow-transit (https://github.com/LM1LC3N7/gladys-krakow-transit)
  and its sister integrations, licensed under the Apache License 2.0: the rest
  of the code.

The only runtime dependency, @gladysassistant/integration-sdk, is licensed
under the Apache License 2.0.

## Data

This product includes data derived from the static GTFS of the public
transport of Poznań (gtfs/stops.json, gtfs/routes.json).

Source: ZTM Poznań (Zarząd Transportu Miejskiego w Poznaniu)

Terms: https://www.ztm.poznan.pl/otwarte-dane/dla-deweloperow/

The two files name the archives they come from ("archives"), the date of their
last publication ("published") and the day they were read ("generated").

Changes made: the stop table keeps the code, name, position and GTFS stop_id
of each stop pole, and the short name of each route. At run time, the
departure times are computed from the timetable archives and the delays of the
real-time feed. The data are provided "as is", without warranty. Their use
here does not imply that the City of Poznań, ZTM or the operators participate
in, sponsor, approve or endorse this software.

Data sources read at run time (not distributed with this software):

- the GTFS archives of the day
  (https://www.ztm.poznan.pl/otwarte-dane/gtfsfiles/) and the GTFS-Realtime
  TripUpdates (https://www.ztm.poznan.pl/otwarte-dane/gtfs-rt/), under the
  same terms;
- Transitous (https://transitous.org/sources/), community routing service
  built on the same timetables and OpenStreetMap (© OpenStreetMap
  contributors, ODbL).

## Trademarks

ZTM (Zarząd Transportu Miejskiego w Poznaniu), MPK Poznań, PEKA and their logos
are or may be names and trademarks of their owners; this integration is
unofficial, not affiliated with nor endorsed by them. No logo is used, and
these names name nothing the integration shows.
