// -----------------------------------------------------------------------------
// Transitous (https://transitous.org): the keyless half of the integration.
//
// Transitous is a free, community-run public transport routing service (MOTIS)
// that loads the operator's timetables — and, for some networks, its real-time
// feed — among a thousand other feeds. It needs no key, and it answers what
// the stop table (src/api/stops.js) cannot: which routes call at a stop, which
// way they go, and when the next ones leave.
//
// Its usage policy (https://transitous.org/api/) asks for a User-Agent naming
// the application and a contact (src/api/http.js sends it), for open-source,
// non-commercial use only, and to stay light: the stop descriptions are cached
// for a day, and the departures are only read when the user has no operator
// key (see src/devices/stop.js), never faster than every two minutes.
//
// Transitous ids are the GTFS ids prefixed with the feed (NETWORK.transitousPrefix).
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import { readBodyJson, request } from './http.js';
import { NETWORK } from '../network.js';
import { normalizeRoute, routeLabel, stopByCode } from './stops.js';

const logger = createLogger({ name: 'transitous' });

export const TRANSITOUS_API_URL = 'https://api.transitous.org/api';

// What a stop is (the routes calling there) only changes with the operator's
// schedule, a few times a year: a day is plenty.
const DESCRIPTION_MAX_AGE_MS = 24 * 60 * 60_000;

/** Error of the Transitous API. */
export class TransitousError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TransitousError';
  }
}

async function getJson(path) {
  const response = await request(`${TRANSITOUS_API_URL}${path}`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new TransitousError(`Transitous ${path.split('?')[0]} answered HTTP ${response.status}`);
  }
  return readBodyJson(response);
}

/**
 * The GTFS id behind a Transitous id: `pl-Poznań_3282` → `3282`. Trip
 * ids carry a date before the prefix (`20261224_04:31_pl-Poznań_1_5756094^Y+`).
 * @param {unknown} transitousId
 */
export function gtfsId(transitousId) {
  const value = String(transitousId ?? '');
  const at = value.lastIndexOf(NETWORK.transitousPrefix);
  return at === -1 ? value : value.slice(at + NETWORK.transitousPrefix.length);
}

/**
 * The label of the route of a Transitous stop time: the one of the stop table
 * for its route_id, else the names Transitous gives.
 * @param {object} entry
 * @returns {string}
 */
function entryRoute(entry) {
  return String(
    routeLabel(gtfsId(entry?.routeId)) ||
      String(entry?.routeShortName ?? '').replace(/^0+(?=.)/, '') ||
      entry?.routeLongName ||
      entry?.displayName ||
      '',
  );
}

/**
 * A headsign without the route it repeats ("5 Zawady" on a board already
 * showing the 5), and without the "/" Poznań leaves at the end of some
 * ("Żabinko/").
 * @param {string} headsign
 * @param {string} route
 */
export function tidyHeadsign(headsign, route) {
  // A headsign is a few words: the cap keeps the regex below linear on a
  // hostile one (80 000 spaces).
  let value = String(headsign ?? '')
    .trim()
    .slice(0, MAX_HEADSIGN);
  const prefix = `${route} `;
  if (route && value.toLowerCase().startsWith(prefix.toLowerCase())) {
    value = value.slice(prefix.length);
  }
  value = value.replace(/[\s/]+$/, '').trim();
  return value || String(headsign ?? '').trim();
}

// Only the stop itself: by default Transitous answers for the stops around it
// too (the other side of the street, the next bay), and a busy one fills the answer:
// the quiet stop next to it would read as empty. One metre: some poles are drawn
// two metres apart.
const THIS_STOP_ONLY = '&radius=1&exactRadius=true';

/**
 * Whether a code stands for a whole station: asked by one id, its departures leave
 * from others. Asked alone, that id has none of its own.
 * @param {{ ids: string[], query: string[] }} stop
 */
const isStation = (stop) => stop.ids.length > stop.query.length;

/**
 * The next departures at one Transitous stop id, restricted to the GTFS stops
 * of the code: Transitous answers for every stop of a group (the poles
 * of Rondo Kaponiera), and the sign of one pole is not the sign of the next.
 * @param {string} id GTFS stop_id (a station answers for its platforms)
 * @param {number} count
 * @param {{ ids: string[], query: string[] }} stop the code: the GTFS stop_ids the
 *   departures may leave from, and the ones asked
 */
async function stopTimesAt(id, count, stop) {
  const ids = new Set(stop.ids);
  const payload = await getJson(
    `/v5/stoptimes?stopId=${encodeURIComponent(NETWORK.transitousPrefix + id)}&n=${count}` +
      (isStation(stop) ? '' : THIS_STOP_ONLY),
  );
  const departures = [];
  for (const entry of Array.isArray(payload?.stopTimes) ? payload.stopTimes : []) {
    if (entry?.cancelled || entry?.tripCancelled) continue;
    const place = entry?.place ?? {};
    if (place.stopId && !ids.has(gtfsId(place.stopId))) continue;
    // A terminus: the trip ends here, nobody boards it.
    if (place.pickupType === 'NOT_ALLOWED') continue;
    const at = Date.parse(place.departure ?? place.arrival);
    const scheduled = Date.parse(place.scheduledDeparture ?? place.scheduledArrival);
    if (!Number.isFinite(at)) continue;
    const route = entryRoute(entry);
    departures.push({
      route,
      headsign: tidyHeadsign(entry.headsign, route),
      tripId: gtfsId(entry.tripId),
      time: Math.floor(at / 1000),
      realtime: entry.realTime === true,
      delaySeconds: Number.isFinite(scheduled) ? Math.round((at - scheduled) / 1000) : 0,
    });
  }
  return departures;
}

/**
 * The next departures of a stop code, from Transitous: the timetable, and the
 * operator's real time where Transitous has it (`realtime: true`).
 *
 * @param {string} code the stop code of the sign
 * @param {{ count?: number }} [options]
 * @returns {Promise<{ route: string, headsign: string, tripId: string, time: number,
 *   realtime: boolean, delaySeconds: number }[]>}
 */
export async function stopTimes(code, { count = 10 } = {}) {
  const stop = stopByCode(code);
  if (!stop) {
    throw new TransitousError(`Stop ${code} is not in the stop table`);
  }
  const answers = await Promise.allSettled(stop.query.map((id) => stopTimesAt(id, count, stop)));
  // A pole numbered anew has two ids, one of which Transitous does not know
  // yet, or not any more (HTTP 404): the other one answers for both.
  const lists = answers.filter(({ status }) => status === 'fulfilled').map(({ value }) => value);
  if (lists.length === 0) throw answers[0].reason;
  return lists.flat().sort((a, b) => a.time - b.time);
}

/** The longest headsign read; the rest is cut. */
const MAX_HEADSIGN = 200;

/** @type {Map<string, { at: number, value: object }>} per stop; `at` on the monotonic clock. */
const descriptions = new Map();

/** Forget every stop description (tests). */
export function clearTransitousCache() {
  descriptions.clear();
}

/**
 * The routes calling at a stop, each with its direction — what tells
 * "Rondo Kaponiera (5 → Zawady)" from the stop across the street —
 * cached for a day; `null` when Transitous cannot answer (the caller falls back on the stop
 * name).
 *
 * @param {string} code
 * @param {{ mono?: number }} [options] `mono`: monotonic time, the age of the cache
 * @returns {Promise<{ code: string, name: string,
 *   routes: { route: string, headsigns: string[] }[] } | null>}
 */
export async function describeStop(code, { mono = performance.now() } = {}) {
  const cached = descriptions.get(code);
  // Monotonic age; a negative one is stale.
  if (cached && mono - cached.at >= 0 && mono - cached.at < DESCRIPTION_MAX_AGE_MS) {
    return cached.value;
  }
  const stop = stopByCode(code);
  if (!stop) return null;
  try {
    // Twenty departures cover every route of all but the busiest stops.
    const departures = await stopTimes(code, { count: 20 });
    // A route may call in both directions at a terminus or on a loop: keep
    // every direction, in order of appearance.
    const byRoute = new Map();
    for (const departure of departures) {
      const headsigns = byRoute.get(departure.route) ?? [];
      if (departure.headsign && !headsigns.includes(departure.headsign)) {
        headsigns.push(departure.headsign);
      }
      byRoute.set(departure.route, headsigns);
    }
    const routes = [...byRoute]
      .map(([route, headsigns]) => ({ route, headsigns }))
      .sort((a, b) => a.route.localeCompare(b.route, 'en', { numeric: true }));
    const value = { code, name: stop.name, routes };
    descriptions.set(code, { at: mono, value });
    return value;
  } catch (err) {
    logger.debug(`Stop ${code} could not be described: ${err.message}`);
    return cached?.value ?? null;
  }
}

/**
 * "5 → Zawady, 13 → Junikowo": the routes of a stop with their directions.
 * @param {{ routes: { route: string, headsigns: string[] }[] } | null} description
 */
export function formatRoutes(description) {
  return (description?.routes ?? [])
    .map(({ route, headsigns }) =>
      headsigns?.length ? `${route} → ${headsigns.join('/')}` : route,
    )
    .join(', ');
}

/**
 * The upcoming departures of a watched stop from Transitous, in the shape the
 * operator's real-time path produces (src/api/realtime.js `boardFromFeed`),
 * so the devices, widgets and scenes do not care where the board came from.
 *
 * @param {{ id: string, routes: string[] }} stop
 * @param {{ now?: number }} [options]
 */
export async function scheduledDepartures(stop, { now = Date.now() } = {}) {
  const nowSeconds = Math.floor(now / 1000);
  const departures = await stopTimes(stop.id, { count: 10 });
  return departures
    .filter((departure) => departure.time >= nowSeconds - 30)
    .filter(
      (departure) =>
        stop.routes.length === 0 || stop.routes.includes(normalizeRoute(departure.route)),
    )
    .map((departure) => ({
      route: departure.route,
      headsign: departure.headsign,
      tripId: departure.tripId,
      runId: departure.tripId,
      time: departure.time,
      minutes: Math.max(0, Math.floor((departure.time - nowSeconds) / 60)),
      delaySeconds: departure.delaySeconds,
      realtime: departure.realtime,
    }));
}
