// -----------------------------------------------------------------------------
// The operator's real-time feed (GTFS-Realtime), read without a key — the
// operator publishes it in the open — and matched with the timetable.
//
// Three consequences of how it is served shape this module:
//
//   - the delays come as ONE TripUpdates feed covering the whole network: it
//     is read once per refresh interval and each stop takes its share from
//     that cache. Watching ten stops costs exactly what watching one does;
//   - an update names a trip, a stop_sequence and a delay, never a stop nor a
//     time: the departures are the ones of the timetable of the day
//     (src/api/timetable.js), moved by the delay of their trip. A trip the
//     feed does not know shows its scheduled time ("~");
//   - a refusal and a rate limit come back as HTTP errors: they are turned
//     into a bilingual message the user can act on (`RealtimeApiError`),
//     rather than a bare "HTTP 403".
//
// A key may travel in the URL (a sister network): no URL is ever logged whole.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import {
  MAX_ERROR_BODY_BYTES,
  readBody,
  readBodyText,
  request,
  SourcePausedError,
} from './http.js';
import {
  GtfsRealtimeDecodeError,
  decodeTripUpdates,
  STOP_SCHEDULE_RELATIONSHIP,
  TRIP_SCHEDULE_RELATIONSHIP,
} from './gtfsRealtime.js';
import { stopPlatformId } from '../config.js';
import { readFloorMs } from '../devices/pollSchedule.js';
import { NETWORK } from '../network.js';
import { normalizeRoute } from './stops.js';
import { tidyHeadsign } from './transitous.js';
import { HORIZON_SECONDS, MISSING_MESSAGE, noteFeedTrips, timetableFor } from './timetable.js';
import { runningVehicles } from './vehicles.js';

const logger = createLogger({ name: 'realtime' });

// A departure this far in the past is a vehicle that has left.
const DEPARTED_GRACE_SECONDS = 30;

// A feed whose header is older than this is not real-time any more: the
// operator's side has stalled. It is still served (it is the best information
// there is), but the logs say so once.
export const STALE_FEED_SECONDS = 5 * 60;

// A TripUpdates header older than this is a feed that stopped: its
// predictions are not shown as real time any more, the read fails (and the
// outage of src/devices/outage.js says so) rather than publish a board of
// hours-old times. Poznań rebuilds its feed every few seconds, day and night
// (a feed without any trip has a fresh header too): ten minutes without a new
// header is a feed that stopped.
export const DEAD_FEED_SECONDS = 10 * 60;

// The floor between two reads of the TripUpdates feed: the operator's own
// rebuild period (Poznań: every few seconds, so the 30 s floor of
// src/network.js decides), never read again sooner.
export const FEED_REBUILD_MS = NETWORK.realtime?.rebuildMs ?? 30_000;

// An open feed has no key: the label only has to exist.
const KEY = NETWORK.realtime?.keyLabel ?? { en: 'API key', fr: 'clé d’API' };

/** Error of the operator's API, with the explanation the user can act on. */
export class RealtimeApiError extends Error {
  /**
   * @param {string} message technical message, for the logs
   * @param {{ status?: number, userMessage?: { en: string, fr: string } }} [details]
   */
  constructor(message, { status, userMessage } = {}) {
    super(message);
    this.name = 'RealtimeApiError';
    this.status = status;
    this.userMessage = userMessage;
  }
}

export const MISSING_KEY_MESSAGE = {
  en: `No ${KEY.en}: create one on the ${NETWORK.operator} developer portal and paste it in the configuration.`,
  fr: `Aucune ${KEY.fr} : créez-en une sur le portail développeurs de ${NETWORK.operator} et collez-la dans la configuration.`,
};

/**
 * A feed the server no longer publishes (HTTP 404 or 410).
 * @param {string} feed
 * @param {number} status
 */
function goneMessage(feed, status) {
  return {
    en: `The ${NETWORK.operator} ${feed} feed is not published any more (HTTP ${status}): no value is shown until it comes back.`,
    fr: `Le flux ${feed} de ${NETWORK.operator} n’est plus publié (HTTP ${status}) : aucune valeur n’est affichée jusqu’à son retour.`,
  };
}

/** A feed answered that is not GTFS-Realtime (HTML page, empty, cut short). */
export const UNREADABLE_FEED_MESSAGE = {
  en: `${NETWORK.operator} answered something that is not a real-time feed (a web page, an empty or cut file): the next refresh will try again.`,
  fr: `${NETWORK.operator} a répondu autre chose qu’un flux temps réel (une page web, un fichier vide ou coupé) : le prochain rafraîchissement réessaiera.`,
};

/**
 * A decoding error given the message the status line shows;
 * any other error as it is.
 * @param {Error} err
 */
export function withUnreadableMessage(err) {
  if (err instanceof GtfsRealtimeDecodeError && !err.userMessage) {
    err.userMessage = UNREADABLE_FEED_MESSAGE;
  }
  return err;
}

/**
 * Turn a refused request into a RealtimeApiError carrying what to do about it.
 * The body is matched loosely and never echoed whole: it is the operator's,
 * not ours.
 *
 * @param {number} status
 * @param {string} body
 * @param {string} feed the feed name, for the logs
 * @returns {RealtimeApiError}
 */
export function realtimeErrorFor(status, body, feed) {
  const text = String(body ?? '').toLowerCase();
  const message = `${NETWORK.operator} ${feed} feed answered HTTP ${status}`;
  // An open feed has no key to refuse nor quota to exhaust: a refusal there
  // is the operator's side failing, which the next refresh may not see.
  const keyed = !NETWORK.realtime?.keyless;
  if (keyed && text.includes('quota')) {
    return new RealtimeApiError(`${message} (quota)`, {
      status,
      userMessage: {
        en: `The quota of your ${KEY.en} is used up. Raise the refresh intervals.`,
        fr: `Le quota de votre ${KEY.fr} est épuisé. Augmentez les intervalles de rafraîchissement.`,
      },
    });
  }
  if (status === 429) {
    return new RealtimeApiError(`${message} (rate limited)`, {
      status,
      userMessage: {
        en: `${NETWORK.operator} is rate limiting requests right now: the next refresh will try again.`,
        fr: `${NETWORK.operator} limite les requêtes en ce moment : le prochain rafraîchissement réessaiera.`,
      },
    });
  }
  if (status === 404 || status === 410) {
    // A feed taken off the server: said as such; the source
    // pauses like after a 5xx (`pauseGone` in `get`).
    return new RealtimeApiError(`${message} (feed gone)`, {
      status,
      userMessage: goneMessage(feed, status),
    });
  }
  if (keyed && (status === 401 || status === 403 || text.includes('key'))) {
    return new RealtimeApiError(`${message} (key refused)`, {
      status,
      userMessage: {
        en: `${NETWORK.operator} refused the API key: check it on the developer portal (${NETWORK.realtime?.portal}).`,
        fr: `${NETWORK.operator} a refusé la clé d’API : vérifiez-la sur le portail développeurs (${NETWORK.realtime?.portal}).`,
      },
    });
  }
  return new RealtimeApiError(message, { status });
}

/**
 * GET one feed with the user's key (none for an open feed).
 *
 * @param {{ api_key: string }} config
 * @param {string} url
 * @param {string} feed the feed name, for the logs and the errors
 * @param {string} accept the media type asked for
 * @returns {Promise<Response>} an OK response
 */
async function get(config, url, feed, accept) {
  if (!config.api_key && !NETWORK.realtime.keyless) {
    throw new RealtimeApiError('No API key configured', { userMessage: MISSING_KEY_MESSAGE });
  }
  const authorized = NETWORK.realtime.authorize(url, config.api_key);
  let response;
  try {
    response = await request(authorized.url, {
      headers: { ...authorized.headers, Accept: accept },
      // A feed taken off the server is asked again ever later, not once per
      // refresh without end.
      pauseGone: true,
    });
  } catch (err) {
    if (err instanceof SourcePausedError) {
      const minutes = Math.max(1, Math.ceil(err.retryInMs / 60_000));
      const gone = err.status === 404 || err.status === 410;
      throw new RealtimeApiError(`${NETWORK.operator} ${feed} feed: ${err.message}`, {
        userMessage: gone
          ? {
              en: `${goneMessage(feed, err.status).en} Next try in ${minutes} min.`,
              fr: `${goneMessage(feed, err.status).fr} Prochain essai dans ${minutes} min.`,
            }
          : {
              en: `${NETWORK.operator} did not answer well lately: next try in ${minutes} min.`,
              fr: `${NETWORK.operator} a mal répondu ces derniers temps : prochain essai dans ${minutes} min.`,
            },
      });
    }
    // A network error message may quote the URL, and the URL may hold the key.
    throw new RealtimeApiError(
      `${NETWORK.operator} ${feed} feed unreachable: ${redact(err.message, config.api_key)}`,
    );
  }
  if (!response.ok) {
    const body = await readBodyText(response, MAX_ERROR_BODY_BYTES).catch(() => '');
    throw realtimeErrorFor(response.status, body, feed);
  }
  return response;
}

/**
 * GET one GTFS-Realtime feed, as bytes.
 *
 * @param {{ api_key: string }} config
 * @param {string} url
 * @param {string} feed the feed name, for the logs and the errors
 * @returns {Promise<Uint8Array>}
 */
export async function readFeed(config, url, feed) {
  const response = await get(
    config,
    url,
    feed,
    'application/x-protobuf, application/octet-stream;q=0.9, */*;q=0.8',
  );
  // A JSON answer is never a protobuf feed: say so rather than "unsupported
  // wire type".
  if (/json/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel().catch(() => {});
    throw new RealtimeApiError(`${NETWORK.operator} ${feed} feed answered JSON, not protobuf`, {
      userMessage: {
        en: `${NETWORK.operator} answered in an unexpected format (JSON instead of GTFS-Realtime): the next refresh will try again.`,
        fr: `${NETWORK.operator} a répondu dans un format inattendu (JSON au lieu de GTFS-Realtime) : le prochain rafraîchissement réessaiera.`,
      },
    });
  }
  return readBody(response);
}

/**
 * A text with the key masked: what may reach the logs.
 * @param {string} text
 * @param {string} key
 */
export function redact(text, key) {
  const value = String(text ?? '');
  return key ? value.split(key).join('***') : value;
}

// --- The feed ------------------------------------------------------------------

/**
 * The last good read of the feed, shared by every stop for one refresh
 * interval.
 * @type {{ mono: number, apiKey: string, timestamp: number | undefined,
 *   trips: ReturnType<typeof decodeTripUpdates>['trips'] } | null}
 */
let feedCache = null;
/** @type {{ apiKey: string, promise: Promise<object> } | null} */
let feedInFlight = null;
let staleFeedReported = false;
/** Where the vehicles were in the last reads, by trip (`runningVehicles`). */
const followedVehicles = new Map();

/**
 * Every stop the integration polls: the typed ones, but also the suggested
 * ones and the devices created from a suggestion, which the configuration
 * does not list. The timetable is read for all of them at once, so the device
 * registry hands them over (src/devices/index.js).
 * @type {{ id: string }[]}
 */
let polledStops = [];

/** @param {{ id: string }[]} stops every stop the devices poll */
export function setPolledStops(stops) {
  polledStops = stops;
}

/** Forget the cached feed (configuration change, tests). */
export function clearRealtimeCache() {
  feedCache = null;
  feedInFlight = null;
  staleFeedReported = false;
  followedVehicles.clear();
  polledStops = [];
}

/**
 * How long the last good read of the feed stands in for a feed served cut
 * short or empty: a file caught while the operator rewrites it. A delay of a
 * few minutes ago still gives the right waits.
 */
export const STALE_FEED_MAX_MS = 5 * 60_000;

async function readTripUpdates(config, mono) {
  const buffer = await readFeed(config, NETWORK.realtime.tripUpdatesUrl, 'TripUpdates');
  // An empty body decodes as a feed without any trip nor header.
  if (buffer.length === 0) throw new GtfsRealtimeDecodeError('empty feed');
  const { timestamp, trips } = decodeTripUpdates(buffer);
  logger.debug(`TripUpdates: ${buffer.length} bytes, ${trips.length} trip(s)`);
  return {
    mono,
    apiKey: config.api_key,
    timestamp,
    trips: runningVehicles(followedVehicles, trips, mono),
  };
}

/**
 * How long a read of the TripUpdates stands for the next asker: a little
 * under the shortest gap the poll schedule lets two reads of a device through
 * (`readFloorMs`, 55 s for 60 s), so a tick the schedule lets through always
 * finds the cache expired and reads the feed — never a 60 s refresh served
 * the same feed twice, two minutes old. The second of margin covers the time
 * between the schedule's clock reading and this one.
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 */
export function feedMaxAgeMs(config) {
  return readFloorMs(Math.max(config.departures_poll_frequency * 1000, FEED_REBUILD_MS)) - 1_000;
}

/**
 * The decoded feed, read at most once per refresh interval whatever the
 * number of stops asking, and once for concurrent askers.
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ mono?: number }} [options] the monotonic clock: a wall clock set
 *   back must not keep an old feed "fresh" until it catches up
 */
export async function getTripUpdates(config, { mono = performance.now() } = {}) {
  const apiKey = config.api_key;
  const lastGood = feedCache?.apiKey === apiKey ? feedCache : null;
  if (lastGood && mono - lastGood.mono < feedMaxAgeMs(config)) return lastGood;
  let promise = feedInFlight?.apiKey === apiKey ? feedInFlight.promise : null;
  if (!promise) {
    promise = readTripUpdates(config, mono).then((feed) => {
      feedCache = feed;
      return feed;
    });
    feedInFlight = { apiKey, promise };
    promise
      .finally(() => {
        if (feedInFlight?.promise === promise) feedInFlight = null;
      })
      .catch(() => {});
  }
  try {
    return await promise;
  } catch (err) {
    if (
      err instanceof GtfsRealtimeDecodeError &&
      lastGood &&
      mono - lastGood.mono < STALE_FEED_MAX_MS
    ) {
      // The cache keeps its age: the next poll reads the feed again.
      logger.debug(`TripUpdates: ${err.message}, the last good read stands in`);
      return lastGood;
    }
    throw withUnreadableMessage(err);
  }
}

// --- Departures --------------------------------------------------------------

/**
 * The delays a trip of the feed may carry, in seconds. Later than that, the
 * vehicle is almost always one left on a trip it does not run (over two
 * hours late on the road, five hours at the first stop, seen 2026-12). The
 * bound is the same at the first stop as after it, so a vehicle that leaves
 * late keeps its delay, whatever it is, when it moves off.
 */
export const MAX_DELAY_SECONDS = 60 * 60;
export const MIN_DELAY_SECONDS = -15 * 60;
/**
 * How much later than the feed says a vehicle may still be at the first stop:
 * the feed is up to two minutes behind when a board is made (its header is half
 * a minute old, it is read once a minute, the vehicle reports every 20 s).
 */
export const MAX_REPORT_LAG_SECONDS = 2 * 60;
/**
 * How far the delay of a vehicle that has not left may be behind the time gone
 * by since its scheduled start: the feed counts one as the other, as of the last
 * report (14 s apart or less for 95 % of them, 2026-12-30). On its way, a vehicle
 * is as far behind as its place is after the first stop in the timetable: more
 * than four minutes after the start, 2 updates of 12,896 were under that, one of
 * a bus still standing, one a slip of the feed (rank 17, then 2, then 20).
 */
export const MAX_START_GAP_SECONDS = 30;
/** How far ahead of now a trip of the feed is looked for. */
const LIVE_AHEAD_SECONDS = 3 * 3600;

/** An update about a vehicle that does not run the trip. */
const isStray = ({ delay }) => Number.isInteger(delay) && delay > MAX_DELAY_SECONDS;

/**
 * What the feed says of a trip, or null. Two vehicles may be announced on one
 * trip (seen in many reads, 2026-12), in an order that changes from one
 * read to the next: their updates are put together, and `delayAt` picks among
 * them by their place on the line, never by their place in the feed. The one
 * that stands still while the other runs the trip is already left out
 * (`runningVehicles`).
 * @param {ReturnType<typeof decodeTripUpdates>['trips']} vehicles
 */
function runOf(vehicles) {
  if (vehicles.length === 0) return null;
  const { CANCELED } = TRIP_SCHEDULE_RELATIONSHIP;
  const running = vehicles.filter(({ relationship }) => relationship !== CANCELED);
  return {
    canceled: running.length === 0,
    alone: running.length === 1 && !running[0].takesOver,
    updates: running.flatMap(({ updates }, vehicle) =>
      updates.map((update) => ({ ...update, vehicle })),
    ),
  };
}

/**
 * The delay the feed gives one of the visits of a trip (the feed names the
 * NEXT stop of the vehicle, seen 2026-12): the one of the last update at or
 * before that stop, as GTFS-Realtime propagates it. With two vehicles on the
 * trip, that is the next one to come to the stop: the most advanced of those
 * that have not served it; at the same place, the one less late. When the time
 * that one gives is over, it has stopped reporting, or is about to be seen past
 * the stop: the next vehicle speaks.
 *
 * A vehicle still at the first stop leaves now at the earliest: its delay is
 * at least the time gone by since the scheduled start, which the feed only
 * gives as of its last report.
 *
 * **The place of a vehicle that waits for its departure means nothing**: the
 * feed puts it at stop 0, but also at 1, 10, 17 or 24 (one trip in 20,
 * 2026-12-30), with the delay of the first stop: -600 s ten minutes before. So
 * until the trip is due to start, a vehicle is at the first stop, whatever the
 * feed says. After that, one alone on its trip still is while its delay is the
 * time gone by since the start.
 *
 * @param {{ updates: { stopSequence?: number, delay?: number, relationship: number,
 *   vehicle?: number }[], alone?: boolean }} trip `vehicle` tells the updates of two
 *   vehicles apart; `alone`: the only one of the trip, from its first stop
 * @param {number} sequence the stop_sequence of the visit
 * @param {object} [clock] in seconds
 * @param {number} [clock.sinceStart] since the scheduled start of the trip
 * @param {number} [clock.feedAge] the age of the feed, below 0 when our clock is late
 * @param {number} [clock.overUnder] the delay under which the departure is over
 * @returns {{ gone: true } | { skipped: true } | { delay: number } | null} `gone`
 *   when no vehicle of the trip will serve the stop, null when the feed says
 *   nothing of it
 */
export function delayAt(
  trip,
  sequence,
  { sinceStart = 0, feedAge = 0, overUnder = -Infinity } = {},
) {
  const placed = trip.updates.filter(({ stopSequence }) => Number.isInteger(stopSequence));
  if (placed.length === 0) return null;
  /** How long the trip had been due to start when the feed was written. */
  const due = sinceStart - feedAge;
  /** The update that speaks for each vehicle still to come. */
  const coming = new Map();
  let served = false;
  for (const update of placed) {
    if (isStray(update)) continue;
    const past = update.stopSequence > sequence;
    const waits = due < 0 || (past && trip.alone && due - update.delay <= MAX_START_GAP_SECONDS);
    if (past && !waits) {
      served = true;
      continue;
    }
    const next = { ...update, place: waits ? 0 : update.stopSequence };
    const last = coming.get(update.vehicle);
    if (!last || comesFirst(next, last) < 0) coming.set(update.vehicle, next);
  }
  // Every vehicle has served this stop, or the only one is over an hour late:
  // the time of the timetable would be a departure that is not coming. A
  // vehicle left on the run of the day before says nothing of the one of today.
  if (coming.size === 0) return served || sinceStart > MAX_DELAY_SECONDS ? { gone: true } : null;
  const words = [...coming.values()]
    .sort(comesFirst)
    .map((update) => wordOf(update, sequence, sinceStart));
  const isOver = (word) => !word?.skipped && (word?.delay ?? 0) < overUnder;
  return words.find((word) => !isOver(word)) ?? words[0];
}

/** Two updates ahead of a stop: the most advanced first, then the less late. */
function comesFirst(a, b) {
  if (a.place !== b.place) return b.place - a.place;
  return (a.delay ?? Number.MAX_VALUE) - (b.delay ?? Number.MAX_VALUE);
}

/** What one update says of a stop at or after its own (see `delayAt`). */
function wordOf(last, sequence, sinceStart) {
  if (last.relationship === STOP_SCHEDULE_RELATIONSHIP.SKIPPED && last.stopSequence === sequence) {
    return { skipped: true };
  }
  if (last.relationship === STOP_SCHEDULE_RELATIONSHIP.NO_DATA) return null;
  if (!Number.isInteger(last.delay) || last.delay < MIN_DELAY_SECONDS) return null;
  if (last.place > 0) return { delay: last.delay };
  // Nobody leaves the first stop ahead of time: early there is a vehicle that
  // waits for its departure.
  return {
    delay: Math.max(0, last.delay, Math.min(sinceStart, last.delay + MAX_REPORT_LAG_SECONDS)),
  };
}

/**
 * The upcoming departures of one watched stop, soonest first, route filter
 * applied: the visits of the timetable around now, each moved by the delay
 * the feed gives its trip.
 *
 * @param {{ timestamp?: number, trips: ReturnType<typeof decodeTripUpdates>['trips'] }} feed
 * @param {Awaited<ReturnType<typeof timetableFor>>} timetable
 * @param {{ id: string, routes: string[] }} stop
 * @param {number} nowSeconds POSIX time
 * @returns {{ route: string, headsign: string, tripId: string, runId: string,
 *   directionId: number | undefined, time: number, minutes: number,
 *   delaySeconds: number | undefined, realtime: boolean, gone: boolean }[]}
 *   `gone`: its time is over, it stays on the board for a few seconds more
 */
export function boardFromFeed(feed, timetable, stop, nowSeconds) {
  /** Every vehicle of a trip, by trip_id. */
  const live = new Map();
  for (const trip of feed.trips) live.set(trip.tripId, [...(live.get(trip.tripId) ?? []), trip]);
  const runs = [];
  /** The service day that speaks for a departure written on two of them. */
  const speaks = new Map();
  for (const { date, start, tables } of timetable.days) {
    for (const visit of tables?.visits.get(stop.id) ?? []) {
      const scheduled = start + visit.time;
      if (scheduled < nowSeconds - MAX_DELAY_SECONDS - DEPARTED_GRACE_SECONDS) continue;
      if (scheduled > nowSeconds + HORIZON_SECONDS) continue;
      const trip = tables.trips.get(visit.trip);
      if (!trip || !tables.runs(trip.service, date)) continue;
      if (stop.routes.length > 0 && !stop.routes.includes(normalizeRoute(trip.route))) continue;
      // The same trip_id runs day after day: without a start_date, the feed
      // speaks of the run of the coming hours.
      const run =
        scheduled < nowSeconds + LIVE_AHEAD_SECONDS
          ? runOf(
              (live.get(visit.trip) ?? []).filter(
                ({ startDate }) => !startDate || startDate === date,
              ),
            )
          : null;
      const headsign = tidyHeadsign(visit.headsign || trip.headsign, trip.route);
      const key = JSON.stringify([scheduled, trip.route, headsign]);
      if (!speaks.has(key) || (run && !speaks.get(key).run)) speaks.set(key, { date, run });
      const sinceStart = nowSeconds - (start + trip.start);
      runs.push({ key, date, scheduled, visit, trip, headsign, run, sinceStart });
    }
  }
  const feedAge = nowSeconds - (feed.timestamp ?? nowSeconds);
  const departures = [];
  /** How many runs of a day share a key: two vehicles at the same time. */
  const alike = new Map();
  for (const { key, date, scheduled, visit, trip, headsign, run, sinceStart } of runs) {
    // Around a holiday the night buses are written twice (seen 2026-12-24): at
    // 27:00 of a day and at 3:00 of the next. One departure: the one the feed
    // follows, the one of the first day otherwise. Its `runId` is the same
    // whichever speaks, so the scenes know the run when the feed changes copy.
    const rank = alike.get(`${date} ${key}`) ?? 0;
    alike.set(`${date} ${key}`, rank + 1);
    if (speaks.get(key).date !== date) continue;
    if (run?.canceled) continue;
    const overUnder = nowSeconds - DEPARTED_GRACE_SECONDS - scheduled;
    const clock = { sinceStart, feedAge, overUnder };
    const word = run ? delayAt(run, visit.sequence, clock) : null;
    if (word?.gone || word?.skipped) continue;
    const time = scheduled + (word?.delay ?? 0);
    if (time < nowSeconds - DEPARTED_GRACE_SECONDS) continue;
    departures.push({
      route: trip.route,
      headsign,
      // The run of a day: the same trip_id tomorrow is another departure.
      tripId: `${date}_${visit.trip}`,
      runId: `${key} ${rank}`,
      directionId: trip.directionId,
      time,
      minutes: Math.max(0, Math.floor((time - nowSeconds) / 60)),
      delaySeconds: word?.delay,
      realtime: word !== null,
      gone: time < nowSeconds,
    });
  }
  return departures.sort((a, b) => a.time - b.time);
}

/**
 * The timetable of the polled stops, its errors as the ones of the feed.
 * @param {string[]} codes
 * @param {number} now
 */
async function readTimetable(codes, now) {
  try {
    return await timetableFor(codes, { now });
  } catch (err) {
    throw new RealtimeApiError(err.message, { userMessage: err.userMessage });
  }
}

/**
 * The upcoming departures of one watched stop (see `boardFromFeed`).
 *
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ id: string, routes: string[] }} stop
 * @param {{ now?: number, mono?: number }} [options]
 *   `now` dates the countdowns (wall clock), `mono` ages the cache
 */
export async function fetchDepartures(
  config,
  stop,
  { now = Date.now(), mono = performance.now() } = {},
) {
  const codes = [...config.watched.stops, ...polledStops, stop].map(({ id }) => id);
  const [feed, timetable] = await Promise.all([
    getTripUpdates(config, { mono }),
    readTimetable(codes, now),
  ]);
  const nowSeconds = Math.floor(now / 1000);
  // A feed without a header cannot say how old its delays are: never shown as
  // real time.
  if (!feed.timestamp) {
    throw new RealtimeApiError(`${NETWORK.operator} TripUpdates feed without a header time`, {
      userMessage: {
        en: `The ${NETWORK.operator} real-time feed carries no date: no departure is shown.`,
        fr: `Le flux temps réel ${NETWORK.operator} ne porte pas de date : aucun passage n’est affiché.`,
      },
    });
  }
  const age = nowSeconds - feed.timestamp;
  if (age > DEAD_FEED_SECONDS) {
    const minutes = Math.round(age / 60);
    throw new RealtimeApiError(`${NETWORK.operator} TripUpdates feed is ${minutes} minutes old`, {
      userMessage: {
        en: `The ${NETWORK.operator} real-time feed has not been updated for ${minutes} min: no departure is shown.`,
        fr: `Le flux temps réel ${NETWORK.operator} n’est plus mis à jour depuis ${minutes} min : aucun passage n’est affiché.`,
      },
    });
  }
  if (age > STALE_FEED_SECONDS && !staleFeedReported) {
    staleFeedReported = true;
    logger.warn(
      `The ${NETWORK.operator} feed is ${Math.round(age / 60)} minutes old: the delays may be out of date.`,
    );
  }
  noteFeedTrips(
    timetable.days,
    feed.trips.map(({ tripId }) => tripId),
  );
  const departures = boardFromFeed(feed, timetable, stop, nowSeconds);
  // "No departure" vouches for the hours to come: with a day of them not
  // read, the board is unknown, not empty.
  const blind = timetable.days.some(
    (day) => !day.tables && day.start < nowSeconds + HORIZON_SECONDS,
  );
  if (departures.length === 0 && blind) {
    throw new RealtimeApiError(`Stop ${stopPlatformId(stop)}: a day of the timetable is missing`, {
      userMessage: MISSING_MESSAGE,
    });
  }
  logger.debug(`Stop ${stopPlatformId(stop)}: ${departures.length} departure(s)`);
  return departures;
}
