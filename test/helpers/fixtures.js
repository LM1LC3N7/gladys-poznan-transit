// -----------------------------------------------------------------------------
// Payloads shared by the suites, all synthetic: a timetable archive (GTFS), the
// page that lists it, the TripUpdates feed (GTFS-Realtime, encoded by the test
// encoder) and the Transitous answers, trimmed to the fields the integration
// reads.
//
// Stops are network landmarks of the stop table (gtfs/stops.json). The stop
// code (written on the pole, stable) is NOT the GTFS stop_id, which only holds
// for the archive it comes from:
//   RKAP71 = 1769, RKAP72 = 1770, RKAP45 = 3282, RKAP01 = 2974  Rondo Kaponiera
//   POGL42 = 1714, POGL01 = 811                                 Poznań Główny
// The feed names a trip, a stop_sequence and a delay: never a stop, nor a
// time. The route_ids are the names riders read ("5", "T7", "PKS").
// -----------------------------------------------------------------------------

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NETWORK } from '../../src/network.js';
import {
  addDays,
  localDay,
  resetTimetable,
  serviceDayStart,
  setTimetableDir,
  startTimetable,
} from '../../src/api/timetable.js';
import { encodeFeed } from './gtfsRealtimeEncoder.js';
import { makeZip } from './zip.js';

/** What `stubFetch` recognises each source by. */
export const FEED = 'getGtfsRtFile';
export const LIST = '/gtfsfiles/';
export const ARCHIVE = 'getGTFSFile';

export const STOP_IDS = {
  RKAP71: '1769',
  RKAP72: '1770',
  RKAP45: '3282',
  RKAP01: '2974',
  POGL42: '1714',
  POGL01: '811',
};

// --- The timetable -------------------------------------------------------------

const csv = (header, rows) => `${[header, ...rows.map((row) => row.join(','))].join('\r\n')}\r\n`;
const two = (value) => String(value).padStart(2, '0');

/** Seconds of a service day → "25:04:10". */
export const clockText = (seconds) =>
  `${two(Math.floor(seconds / 3600))}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;

/**
 * A GTFS archive.
 * @param {{ calendar: [string, string, string, string?][], trips: object[],
 *   files?: Record<string, string | undefined> }} shape
 *   `calendar`: service, first day, last day, the week ("1111111", Monday
 *   first); `trips`: `{ id, service, route, headsign, direction, calls: [{ stop,
 *   sequence, time, pickup, headsign }] }` (time in seconds of the service day,
 *   or a text); `files` replaces a file, or removes it (undefined)
 */
export function gtfsZip({ calendar, trips, files = {} }) {
  const routes = [...new Set(trips.map(({ route = '5' }) => route))];
  const all = {
    'calendar.txt': csv(
      'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date',
      calendar.map(([service, first, last, week = '1111111']) => [service, ...week, first, last]),
    ),
    'routes.txt': csv(
      'route_id,agency_id,route_short_name,route_type',
      routes.map((route) => [route, '2', route, '0']),
    ),
    'stops.txt': csv(
      'stop_id,stop_code,stop_name',
      Object.entries(STOP_IDS).map(([code, id]) => [id, code, `"Stop ${code}"`]),
    ),
    'stop_times.txt': csv(
      'trip_id,arrival_time,departure_time,stop_id,stop_sequence,stop_headsign,pickup_type,drop_off_type',
      trips.flatMap(({ id, calls }) =>
        calls.map(({ stop = 'RKAP71', sequence = 4, time, pickup = 0, headsign = '' }) => {
          const text = typeof time === 'number' ? clockText(time) : time;
          return [id, text, text, STOP_IDS[stop], sequence, `"${headsign}"`, pickup, 0];
        }),
      ),
    ),
    'trips.txt': csv(
      'route_id,service_id,trip_id,trip_headsign,direction_id',
      trips.map(({ id, service, route = '5', headsign = 'Górczyn', direction = 0 }) => [
        route,
        service,
        id,
        `"${headsign}"`,
        direction,
      ]),
    ),
    ...files,
  };
  return makeZip(Object.fromEntries(Object.entries(all).filter(([, text]) => text !== undefined)));
}

/** The page of the open data that lists the archives. @param {object[]} archives */
export function listPage(archives) {
  const rows = archives.map(
    ({ name, size = '4.5 MB', date = '23.12.2026, 07:48:20' }) =>
      `<tr>\n<td>${name}</td>\n<td>${size}</td>\n<td>${date}</td>\n<td><a href="#">Pobierz</a></td></tr>`,
  );
  return `<!doctype html><html><body><table>${rows.join('\n')}</table></body></html>`;
}

/** The answer of an archive, under the name the server gives it. */
export const archiveAnswer = (name, bytes) => ({
  status: 200,
  body: new Uint8Array(bytes),
  headers: { 'Content-Disposition': `attachment; filename="${name}"` },
});

/**
 * The TripUpdates feed: one update per trip.
 * @param {{ trip: string, sequence?: number, delay?: number, date?: string,
 *   canceled?: boolean, skipped?: boolean }[]} updates
 * @param {number} [timestamp] of the header, in seconds
 */
export function tripFeed(updates, timestamp = Math.floor(Date.now() / 1000)) {
  return encodeFeed({
    timestamp,
    entities: updates.map(({ trip, sequence = 0, delay = 0, date, canceled, skipped }) => ({
      id: trip,
      tripUpdate: {
        trip: {
          tripId: trip,
          routeId: '5',
          startDate: date,
          scheduleRelationship: canceled ? 3 : undefined,
        },
        stopTimeUpdates: [
          {
            stopSequence: sequence,
            arrival: { delay },
            scheduleRelationship: skipped ? 1 : undefined,
          },
        ],
      },
    })),
  });
}

/**
 * The routes of `stubFetch` for a timetable and a feed around `now`.
 *
 * @param {number} now ms
 * @param {{ minutes: number, stop?: string, route?: string, headsign?: string,
 *   delay?: number | null, id?: string, sequence?: number, canceled?: boolean,
 *   startedAgo?: number }[]} departures
 *   `minutes` from now to the SCHEDULED time; `delay` (seconds) puts the trip
 *   in the feed, null leaves it out of it (0 by default). The trip starts at that
 *   stop, or left another one `startedAgo` minutes ago
 * @param {{ timestamp?: number }} [options] the header of the feed
 */
export function world(now, departures, { timestamp = Math.floor(now / 1000) } = {}) {
  const today = localDay(now).date;
  const days = [-2, -1, 0, 1, 2, 3].map((offset) => addDays(today, offset));
  const trips = departures.map((departure, index) => {
    const at = now + departure.minutes * 60_000;
    const { startedAgo } = departure;
    const { date } = localDay(startedAgo === undefined ? at : now - startedAgo * 60_000);
    const timeOf = (ms) => Math.floor(ms / 1000) - serviceDayStart(date);
    return {
      id: departure.id ?? `1_${index}^Y+`,
      service: date,
      route: departure.route,
      headsign: departure.headsign,
      calls: [
        ...(startedAgo === undefined
          ? []
          : [{ stop: 'POGL01', sequence: 0, time: timeOf(now - startedAgo * 60_000) }]),
        { stop: departure.stop, sequence: departure.sequence ?? 4, time: timeOf(at) },
      ],
    };
  });
  const name = `${days[0]}_${days.at(-1)}.zip`;
  const bytes = gtfsZip({
    calendar: days.map((day) => [day, day, day]),
    // An archive is never empty: a trip of another stop is always there.
    trips: [
      ...trips,
      { id: 'other', service: today, calls: [{ stop: 'POGL01', time: 0, pickup: 1 }] },
    ],
  });
  const updates = departures
    .map((departure, index) => ({ ...departure, trip: trips[index].id }))
    .filter(({ delay }) => delay !== null)
    .map(({ trip, delay = 0, canceled }) => ({ trip, delay, canceled, sequence: 1 }));
  return {
    [FEED]: tripFeed(updates, timestamp),
    [LIST]: listPage([{ name }]),
    [ARCHIVE]: archiveAnswer(name, bytes),
  };
}

/**
 * A timetable module started on a /data of its own, reset and removed at the
 * end of the test.
 * @param {import('node:test').TestContext} t
 */
export async function useTimetable(t) {
  const dir = await mkdtemp(join(tmpdir(), 'poznan-timetable-'));
  t.after(async () => {
    await resetTimetable();
    setTimetableDir('/data');
    await rm(dir, { recursive: true, force: true });
  });
  await resetTimetable();
  setTimetableDir(dir);
  await startTimetable();
  return dir;
}

// --- Transitous ---------------------------------------------------------------

/**
 * /v5/stoptimes for one stop: departures `minutes` from `now` (ms). The
 * default route is the tram 5, leaving from RKAP71.
 */
export function stopTimesPayload(now, entries) {
  const iso = (ms) => new Date(ms).toISOString();
  const prefix = NETWORK.transitousPrefix;
  return {
    stopTimes: entries.map(
      (
        {
          minutes,
          routeId = '5',
          shortName = '5',
          headsign = 'Górczyn',
          stopId = '1769',
          delayMinutes = 0,
          cancelled = false,
          realTime = false,
          pickupType = 'NORMAL',
        },
        index,
      ) => ({
        place: {
          name: 'Rondo Kaponiera',
          stopId: `${prefix}${stopId}`,
          departure: iso(now + (minutes + delayMinutes) * 60_000),
          scheduledDeparture: iso(now + minutes * 60_000),
          pickupType,
        },
        realTime,
        headsign,
        tripId: `20261224_04:31_${prefix}T${index}`,
        routeId: `${prefix}${routeId}`,
        routeShortName: shortName,
        cancelled,
        tripCancelled: false,
      }),
    ),
  };
}
