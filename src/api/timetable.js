// -----------------------------------------------------------------------------
// The timetable of the day, read at run time from the static GTFS.
//
// Why at run time: the TripUpdates of Poznań name a trip, ONE delay and a
// stop_sequence — no stop_id, no time. A departure is the timetable time plus
// the delay, so the timetable must be the one the feed speaks of, and it
// changes every few days (2026-12: 20261215_20261223, 20261221_20261222,
// 20261223_20261224, 20261225_20261225…), under trip_ids numbered anew. Only
// the stop codes are stable (2023 → 2026): they stay shipped (gtfs/), and
// each archive says which stop_ids are behind them that day.
//
// Which archive: the page of the open data lists one archive per period
// ("20261223_20261224.zip"), with its size and its publication time. Periods
// overlap: a day takes the archive that starts last among those covering it
// (the most specific one), then the one published last.
//
//   - the list is read every 3 hours at most, only while a stop is watched;
//     an hour after a list that does not cover a day, or when the feed speaks
//     of trips no archive knows; 2, 5, 15 then 60 minutes after a failure;
//   - an archive (1 to 12 MB) is downloaded once, and again when the list
//     gives the same name another size or publication time;
//   - an unknown name answers 200 with ANOTHER archive: the name the answer
//     carries and the calendar inside must match the name asked for;
//   - the archives and the time of the last attempt are kept in /data, so a
//     restart downloads nothing again (the attempt is dated in /data before
//     the request). When /data cannot be read or written, a run asks nothing
//     in its first 10 minutes: a restart loop downloads nothing.
//
// Three service days matter: today, yesterday in the small hours (a night
// service runs to 30:32), and tomorrow (read ahead). stop_times.txt has over a
// million rows: it is inflated as a stream, bounded, and only the rows of the
// watched stops are kept (src/api/gtfsZip.js `readCsvColumns`).
//
// A missing archive is an error, never an empty board: "no departure" is only
// said by a timetable that was read.
// -----------------------------------------------------------------------------

import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createLogger } from '@gladysassistant/integration-sdk';
import { NETWORK, TIME_ZONE } from '../network.js';
import { readBody, readBodyText, request, SourcePausedError } from './http.js';
import { readCsvColumns } from './gtfsZip.js';

const logger = createLogger({ name: 'timetable' });

const MINUTE = 60_000;
/** The list is not read again before 3 hours when all is well. */
export const LIST_CHECK_MS = 180 * MINUTE;
/** A day no archive covers, or a feed of unknown trips: an hour. */
export const LIST_RETRY_MS = 60 * MINUTE;
/** Two attempts are never closer than this, whatever the reason. */
export const ATTEMPT_FLOOR_MS = 2 * MINUTE;
/** The wait after 1, 2, 3, then 4 failures in a row and more. */
export const FAILURE_WAITS_MS = [2 * MINUTE, 5 * MINUTE, 15 * MINUTE, 60 * MINUTE];
/** /data unreadable or not writable: nothing asked in the first minutes of a run. */
export const DATA_TROUBLE_WAIT_MS = 10 * MINUTE;
/** The page of the list is 300 KB (2026-12, 493 archives). */
export const MAX_LIST_BYTES = 2 * 1024 * 1024;
/** The biggest archive seen is 12 MB (2026-10). */
export const MAX_ARCHIVE_BYTES = 24 * 1024 * 1024;
/** Two minutes for 12 MB: a slow line, not a stalled one. */
const ARCHIVE_TIMEOUT_MS = 120_000;
/** stop_times.txt: 1.2 million rows, 60 MB once inflated (2026-12). */
const STOP_TIMES_BOUNDS = { maxInflatedBytes: 200 * 1024 * 1024, maxRows: 4_000_000 };
/** Every other file: 51,000 trips at most (2026-12). */
const FILE_BOUNDS = { maxInflatedBytes: 32 * 1024 * 1024, maxRows: 300_000 };
/** /data unreadable: read again 10 s later, then twice as late, up to 5 min. */
const LOAD_RETRY_MIN_MS = 10_000;
const LOAD_RETRY_MAX_MS = 5 * MINUTE;
/** A read of /data that has not answered by then has failed. */
const DATA_READ_TIMEOUT_MS = 10_000;
const MAX_INDEX_BYTES = 256 * 1024;
/** A departure this far ahead is shown; also what an empty board vouches for. */
export const HORIZON_SECONDS = 12 * 3600;
/** Before 10:00 yesterday's service may still run (30:32, and an hour late). */
const YESTERDAY_UNTIL_HOUR = 10;
/** Before 5:00 a board without yesterday's service would miss the night lines. */
const YESTERDAY_REQUIRED_UNTIL_HOUR = 5;
/** Feeds this small (the night) say nothing about the timetable in use. */
const MIN_FEED_TRIPS = 20;

/** The timetable cannot answer; `userMessage` says why, for the status line. */
export class TimetableError extends Error {
  /**
   * @param {string} message
   * @param {{ en: string, fr: string }} userMessage
   */
  constructor(message, userMessage) {
    super(message);
    this.name = 'TimetableError';
    this.userMessage = userMessage;
  }
}

export const LOADING_MESSAGE = {
  en: `The ${NETWORK.operator} timetable is being read: the departures come with one of the next refreshes.`,
  fr: `Les horaires ${NETWORK.operator} sont en cours de lecture : les passages arrivent avec un des prochains rafraîchissements.`,
};

export const MISSING_MESSAGE = {
  en: `The ${NETWORK.operator} timetable of the day could not be read: no departure is shown until it is (next try within the hour).`,
  fr: `Les horaires ${NETWORK.operator} du jour n’ont pas pu être lus : aucun passage n’est affiché d’ici là (nouvel essai dans l’heure).`,
};

// --- Days ---------------------------------------------------------------------

const localParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function partsAt(ms) {
  return Object.fromEntries(
    localParts.formatToParts(new Date(ms)).map(({ type, value }) => [type, value]),
  );
}

/** The local date and hour of an instant: `{ date: "20261224", hour: 7 }`. @param {number} ms */
export function localDay(ms) {
  const { year, month, day, hour } = partsAt(ms);
  return { date: `${year}${month}${day}`, hour: Number(hour) };
}

const utcOf = (date, hour = 0) =>
  Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)), hour);

/** @param {string} date "20261224" @param {number} days */
export function addDays(date, days) {
  return new Date(utcOf(date) + days * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '');
}

/**
 * The origin of the times of a service day, in POSIX seconds: noon minus 12
 * hours, as GTFS defines it. It is midnight, except on the two days the clocks
 * change. @param {string} date "20261224"
 */
export function serviceDayStart(date) {
  const guess = utcOf(date, 12);
  const { year, month, day, hour, minute } = partsAt(guess);
  const local = Date.UTC(Number(year), month - 1, Number(day), Number(hour), Number(minute));
  return (guess - (local - guess)) / 1000 - 12 * 3600;
}

/** "25:04:10" → seconds from the origin of the service day, or null. @param {string} text */
export function gtfsSeconds(text) {
  const match = /^(\d{1,2}):([0-5]\d):([0-5]\d)$/.exec(String(text ?? '').trim());
  return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : null;
}

/** The days of service an instant needs. @param {number} ms */
export function serviceDays(ms) {
  const { date, hour } = localDay(ms);
  return [
    ...(hour < YESTERDAY_UNTIL_HOUR
      ? [{ date: addDays(date, -1), required: hour < YESTERDAY_REQUIRED_UNTIL_HOUR }]
      : []),
    { date, required: true },
    { date: addDays(date, 1), required: false },
  ];
}

// --- The list -----------------------------------------------------------------

/**
 * @typedef {{ name: string, size: string, date: string }} Listed `date` is the
 *   publication, "2026-12-23 07:48:20"
 */

const ARCHIVE_NAME = /^(\d{8})_(\d{8})\.zip$/;
const LISTED_ROW =
  /<td>\s*(\d{8}_\d{8}\.zip)\s*<\/td>\s*<td>\s*([^<]{1,32}?)\s*<\/td>\s*<td>\s*(\d\d)\.(\d\d)\.(\d{4}), (\d\d:\d\d:\d\d)\s*<\/td>/g;

const periodOf = (name) => {
  const [, start, end] = ARCHIVE_NAME.exec(name) ?? [];
  return { start, end };
};

/** The archives of the page of the list. @param {string} html @returns {Listed[]} */
export function parseList(html) {
  return [...html.matchAll(LISTED_ROW)]
    .map(([, name, size, day, month, year, time]) => ({
      name,
      size,
      date: `${year}-${month}-${day} ${time}`,
    }))
    .filter(({ name }) => periodOf(name).start <= periodOf(name).end);
}

/**
 * The archive of a service day: the one that starts last among those covering
 * it, then the one published last. @param {Listed[]} list @param {string} date
 * @returns {Listed | null}
 */
export function archiveOfDay(list, date) {
  let best = null;
  for (const entry of list) {
    const { start, end } = periodOf(entry.name);
    if (date < start || date > end) continue;
    const bestStart = best && periodOf(best.name).start;
    if (!best || start > bestStart || (start === bestStart && entry.date > best.date)) best = entry;
  }
  return best;
}

const sameArchive = (a, b) => a.name === b.name && a.size === b.size && a.date === b.date;

// --- An archive ---------------------------------------------------------------

/**
 * What is kept of an archive: the visits of the watched stops, their trips,
 * and the services by day.
 * @typedef {{ codes: Set<string>, visits: Map<string, { trip: string,
 *   sequence: number, time: number, headsign: string }[]>,
 *   trips: Map<string, { route: string, headsign: string,
 *     directionId: number | undefined, service: string, start: number }>,
 *   tripIds: Set<string>, runs: (service: string, date: string) => boolean }} Tables
 */

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** The services of calendar.txt and calendar_dates.txt. */
async function readCalendar(zip) {
  const services = new Map();
  const exceptions = new Map();
  let first = '99999999';
  let last = '00000000';
  await readCsvColumns(
    zip,
    'calendar.txt',
    ['service_id', ...WEEKDAYS, 'start_date', 'end_date'],
    (row) => {
      if (!/^\d{8}$/.test(row.start_date) || !/^\d{8}$/.test(row.end_date)) return;
      services.set(row.service_id, row);
      if (row.start_date < first) first = row.start_date;
      if (row.end_date > last) last = row.end_date;
    },
    FILE_BOUNDS,
  );
  await readCsvColumns(
    zip,
    'calendar_dates.txt',
    ['service_id', 'date', 'exception_type'],
    (row) => exceptions.set(`${row.date}|${row.service_id}`, row.exception_type),
    FILE_BOUNDS,
  ).catch((err) => {
    // calendar_dates.txt is optional; a broken one is not.
    if (!/missing from the archive/.test(err.message)) throw err;
  });
  const runs = (service, date) => {
    const exception = exceptions.get(`${date}|${service}`);
    if (exception === '1') return true;
    if (exception === '2') return false;
    const row = services.get(service);
    if (!row || date < row.start_date || date > row.end_date) return false;
    return row[WEEKDAYS[new Date(utcOf(date)).getUTCDay()]] === '1';
  };
  return { first, last, runs };
}

/** The route label riders read: the short name without leading zeros. */
const labelOf = (row) => (row.route_short_name || row.route_id).replace(/^0+(?=.)/, '');

/**
 * Read an archive for some stop codes, as a stream and bounded; refused when
 * its calendar is not the one of its name, or when a table is empty.
 * @param {Uint8Array} bytes @param {string} name @param {Iterable<string>} codes
 * @returns {Promise<Tables>}
 */
export async function readArchive(bytes, name, codes) {
  const zip = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const watched = new Set(codes);
  const { start, end } = periodOf(name);
  const { first, last, runs } = await readCalendar(zip);
  if (first > start || last < end) {
    throw new Error(`${name}: its calendar runs from ${first} to ${last}`);
  }
  const labels = new Map();
  await readCsvColumns(
    zip,
    'routes.txt',
    ['route_id', 'route_short_name'],
    (row) => labels.set(row.route_id, labelOf(row)),
    FILE_BOUNDS,
  );
  const codeOfStop = new Map();
  let stops = 0;
  await readCsvColumns(
    zip,
    'stops.txt',
    ['stop_id', 'stop_code'],
    (row) => {
      stops += 1;
      if (watched.has(row.stop_code)) codeOfStop.set(row.stop_id, row.stop_code);
    },
    FILE_BOUNDS,
  );
  const visits = new Map();
  /** The scheduled start of each trip of a visit: its first row. */
  const starts = new Map();
  let head = { trip: null, time: '' };
  let stopTimes = 0;
  await readCsvColumns(
    zip,
    'stop_times.txt',
    [
      'trip_id',
      'arrival_time',
      'departure_time',
      'stop_id',
      'stop_sequence',
      'stop_headsign',
      'pickup_type',
    ],
    (row) => {
      stopTimes += 1;
      if (row.trip_id !== head.trip) {
        head = { trip: row.trip_id, time: row.departure_time || row.arrival_time };
      }
      const code = codeOfStop.get(row.stop_id);
      // pickup_type 1: the vehicle ends there, nobody boards.
      if (code === undefined || row.pickup_type === '1') return;
      const time = gtfsSeconds(row.departure_time || row.arrival_time);
      const sequence = Number(row.stop_sequence);
      if (time === null || !Number.isInteger(sequence)) return;
      if (!visits.has(code)) visits.set(code, []);
      visits
        .get(code)
        .push({ trip: row.trip_id, sequence, time, headsign: row.stop_headsign ?? '' });
      if (!starts.has(row.trip_id)) starts.set(row.trip_id, gtfsSeconds(head.time) ?? time);
    },
    STOP_TIMES_BOUNDS,
  );
  const trips = new Map();
  const tripIds = new Set();
  await readCsvColumns(
    zip,
    'trips.txt',
    ['route_id', 'service_id', 'trip_id', 'trip_headsign', 'direction_id'],
    (row) => {
      tripIds.add(row.trip_id);
      if (!starts.has(row.trip_id)) return;
      trips.set(row.trip_id, {
        route: labels.get(row.route_id) ?? row.route_id,
        headsign: row.trip_headsign ?? '',
        directionId: row.direction_id ? Number(row.direction_id) : undefined,
        service: row.service_id,
        start: starts.get(row.trip_id),
      });
    },
    FILE_BOUNDS,
  );
  if (labels.size === 0 || stops === 0 || stopTimes === 0 || tripIds.size === 0) {
    throw new Error(`${name}: an empty table`);
  }
  return { codes: watched, visits, trips, tripIds, runs };
}

// --- State --------------------------------------------------------------------

/** @type {Listed[]} the archives of the last list, from yesterday on */
let listed = [];
/**
 * The archives at hand, by name. `bytes` only when /data could not take them.
 * @type {Map<string, Listed & { bytes?: Uint8Array, tables?: Tables }>}
 */
const held = new Map();
/** Every stop code asked for so far. @type {Set<string>} */
const wantedCodes = new Set();
/** Monotonic times of the last list read whole, and of the last attempt. */
let checkedAt = -Infinity;
let attemptedAt = -Infinity;
let failures = 0;
/** The feed speaks of trips no archive knows (`noteFeedTrips`). */
let soon = false;
let inFlight = null;
let extractions = Promise.resolve();
let loadTimer = null;
let loadRetryMs = null;
let loadPromise = null;
let startedAt = -Infinity;
let dataTrouble = false;
// Nothing is read nor written before `startTimetable`: a test, or a run that
// never started, leaves /data and the network alone.
let stopped = true;
let dataDir = '/data';
let saveQueue = Promise.resolve();
let clock = { now: () => Date.now(), monotonic: () => performance.now() };
/** The reads of /data, replaced by the tests (EIO, EACCES without chmod). */
let readData = readFile;

/** Replace the read of /data (tests); no argument puts the real one back. */
export function setTimetableReader(reader) {
  readData = reader ?? readFile;
}

/** Where the archives are kept (tests). @param {string} dir */
export function setTimetableDir(dir) {
  dataDir = dir;
}

/** The clocks (tests). */
export function setTimetableClock(next = {}) {
  clock = { now: () => Date.now(), monotonic: () => performance.now(), ...next };
}

/** The delay of the pending read of an unreadable /data, or null (tests). */
export function pendingLoadRetryMs() {
  return loadTimer ? loadRetryMs : null;
}

/** Back to a fresh start (tests). */
export async function resetTimetable() {
  stopped = true;
  await inFlight?.catch(() => {});
  await extractions;
  await saveQueue;
  clearTimeout(loadTimer);
  listed = [];
  held.clear();
  wantedCodes.clear();
  checkedAt = -Infinity;
  attemptedAt = -Infinity;
  startedAt = -Infinity;
  failures = 0;
  soon = false;
  inFlight = null;
  loadTimer = null;
  loadRetryMs = null;
  loadPromise = null;
  dataTrouble = false;
  setTimetableClock();
  setTimetableReader();
}

// --- /data --------------------------------------------------------------------

const indexFile = () => `${dataDir}/timetable.json`;
const archiveFile = (name) => `${dataDir}/gtfs-${name}`;
const KEPT_FILE = /^gtfs-(\d{8}_\d{8}\.zip)(\.tmp)?$/;

/** A promise given `ms` at most: past it, an error. */
async function within(promise, ms, what) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${what}: no answer`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const identity = ({ name, size, date }) => ({ name, size, date });

function serialize() {
  const wallNow = clock.now();
  const monoNow = clock.monotonic();
  const wallOf = (mono) => (Number.isFinite(mono) ? Math.round(wallNow - (monoNow - mono)) : null);
  return `${JSON.stringify({
    version: 1,
    attemptedAt: wallOf(attemptedAt),
    checkedAt: wallOf(checkedAt),
    failures,
    listed,
    // An archive /data could not take is not promised to the next run.
    held: [...held.values()].filter((archive) => !archive.bytes).map(identity),
  })}\n`;
}

/** One write at a time, whole or not at all; a failed one is logged. @returns {Promise<boolean>} */
function write(file, content) {
  if (stopped) return saveQueue.then(() => false);
  const done = saveQueue.then(async () => {
    try {
      await mkdir(dataDir, { recursive: true });
      await writeFile(`${file}.tmp`, content);
      await rename(`${file}.tmp`, file);
      return true;
    } catch (err) {
      logger.warn(`Timetable not saved to /data: ${err.code ?? err.message}`);
      dataTrouble = true;
      return false;
    }
  });
  saveQueue = done.then(() => {});
  return done;
}

const saveIndex = () => write(indexFile(), serialize());

/** Remove the archives nothing needs any more, a run cut short included. */
async function sweep() {
  const names = await readdir(dataDir).catch(() => []);
  for (const file of names) {
    const [, name] = KEPT_FILE.exec(file) ?? [];
    if (name && !(held.has(name) && file === `gtfs-${name}`)) {
      await unlink(`${dataDir}/${file}`).catch(() => {});
    }
  }
}

const isListed = (entry) =>
  typeof entry?.name === 'string' &&
  ARCHIVE_NAME.test(entry.name) &&
  typeof entry.size === 'string' &&
  entry.size.length <= 32 &&
  typeof entry.date === 'string' &&
  /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(entry.date);

/**
 * The index of the previous run. A time in the future (a clock set back, a
 * file edited) is ignored. A file that cannot be read now is read again 10 s
 * later, then twice as late each time up to 5 minutes, one read at a time; a
 * file read but invalid is not: the next list rewrites it. Never throws.
 * @returns {Promise<'read' | 'absent' | 'invalid' | 'unreadable' | 'skipped'>}
 */
async function loadIndex() {
  clearTimeout(loadTimer);
  loadTimer = null;
  let text;
  try {
    text = await within(
      Promise.resolve(readData(indexFile(), 'utf8')),
      DATA_READ_TIMEOUT_MS,
      'timetable.json',
    );
  } catch (err) {
    if (stopped) return 'skipped';
    if (err.code === 'ENOENT') return 'absent';
    dataTrouble = true;
    loadRetryMs = Math.min(
      loadRetryMs === null ? LOAD_RETRY_MIN_MS : loadRetryMs * 2,
      LOAD_RETRY_MAX_MS,
    );
    logger.warn(
      `Timetable not read from /data (${err.code ?? err.message}): next try in ${loadRetryMs / 1000} s`,
    );
    loadTimer = setTimeout(() => (loadPromise = loadIndex()), loadRetryMs);
    loadTimer.unref?.();
    return 'unreadable';
  }
  if (stopped) return 'skipped';
  loadRetryMs = null;
  try {
    if (text.length > MAX_INDEX_BYTES) throw new Error('too large');
    const saved = JSON.parse(text);
    const lists = [saved?.listed, saved?.held];
    if (!lists.every((list) => Array.isArray(list) && list.every(isListed))) {
      throw new Error('unexpected content');
    }
    const wallNow = clock.now();
    const monoNow = clock.monotonic();
    const monoOf = (wall) => {
      const age = wallNow - Number(wall ?? NaN);
      return Number.isFinite(age) && age >= 0 ? monoNow - age : -Infinity;
    };
    // What this run already read wins over the saved state.
    if (listed.length === 0) {
      listed = saved.listed.map(identity);
      checkedAt = monoOf(saved.checkedAt);
      failures =
        Number.isInteger(saved.failures) && saved.failures > 0 ? Math.min(saved.failures, 99) : 0;
    }
    for (const archive of saved.held) {
      if (!held.has(archive.name)) held.set(archive.name, identity(archive));
    }
    attemptedAt = Math.max(attemptedAt, monoOf(saved.attemptedAt));
    noteTimetableDate();
    return 'read';
  } catch (err) {
    logger.warn(`Timetable in /data ignored (${err.message}): the next list rewrites it`);
    return 'invalid';
  }
}

// --- The list and the archives ------------------------------------------------

/** The archives of the days that matter now, without duplicates. */
function neededArchives() {
  const names = new Map();
  for (const { date } of serviceDays(clock.now())) {
    const archive = archiveOfDay(listed, date);
    if (archive) names.set(archive.name, archive);
  }
  return [...names.values()];
}

/** Whether the list may be read now (see the top of this file). @param {number} mono */
function due(mono) {
  if (dataTrouble && mono - startedAt < DATA_TROUBLE_WAIT_MS) return false;
  const since = mono - attemptedAt;
  if (since < ATTEMPT_FLOOR_MS) return false;
  if (failures > 0) {
    return since >= FAILURE_WAITS_MS[Math.min(failures, FAILURE_WAITS_MS.length) - 1];
  }
  if (listed.length === 0 || neededArchives().some(({ name }) => !held.has(name))) return true;
  const uncovered = serviceDays(clock.now()).some(({ date }) => !archiveOfDay(listed, date));
  if ((uncovered || soon) && since >= LIST_RETRY_MS) return true;
  return mono - checkedAt >= LIST_CHECK_MS;
}

async function readList() {
  const response = await request(NETWORK.gtfs.listUrl, { headers: { Accept: 'text/html' } });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`list: HTTP ${response.status}`);
  }
  const all = parseList(await readBodyText(response, MAX_LIST_BYTES));
  if (all.length === 0) throw new Error('list: no archive on the page');
  const yesterday = addDays(localDay(clock.now()).date, -1);
  return all.filter(({ name }) => periodOf(name).end >= yesterday);
}

/** Download an archive, read it, then keep it. @param {Listed} archive */
async function download(archive) {
  const response = await request(NETWORK.gtfs.archiveUrl(archive.name), {
    headers: { Accept: 'application/zip, application/octet-stream;q=0.9, */*;q=0.8' },
    timeoutMs: ARCHIVE_TIMEOUT_MS,
  });
  const given = /filename="?([^";]+)"?/i.exec(response.headers.get('content-disposition') ?? '');
  if (!response.ok || (given && given[1] !== archive.name)) {
    await response.body?.cancel().catch(() => {});
    throw new Error(
      response.ok
        ? `${archive.name}: the server gave ${given[1].slice(0, 40)}`
        : `${archive.name}: HTTP ${response.status}`,
    );
  }
  const bytes = await readBody(response, MAX_ARCHIVE_BYTES);
  const tables = await queued(() => readArchive(bytes, archive.name, wantedCodes));
  if (stopped) return;
  const saved = await within(
    write(archiveFile(archive.name), bytes),
    DATA_READ_TIMEOUT_MS,
    archive.name,
  ).catch(() => false);
  held.set(archive.name, { ...identity(archive), tables, ...(saved ? {} : { bytes }) });
  noteTimetableDate();
  logger.info(`Timetable ${archive.name} read (published ${archive.date})`);
}

/** One archive is read at a time: the memory of one, not of three. */
function queued(run) {
  const result = extractions.then(run);
  extractions = result.then(
    () => {},
    () => {},
  );
  return result;
}

async function readListAndArchives(mono) {
  const attemptBefore = attemptedAt;
  attemptedAt = mono;
  // The attempt is dated in /data before the request. A slow /data holds the
  // request 2 s at most; one that refuses the write cannot date it: the
  // request waits for the first minutes of the run.
  const saved = await within(saveIndex(), 2_000, '/data').catch(() => null);
  if (stopped) return;
  if (saved === false && clock.monotonic() - startedAt < DATA_TROUBLE_WAIT_MS) {
    attemptedAt = attemptBefore;
    return;
  }
  let failure = null;
  try {
    listed = await readList();
    checkedAt = clock.monotonic();
    soon = false;
    for (const archive of neededArchives()) {
      const own = held.get(archive.name);
      if (stopped) return;
      if (own && sameArchive(own, archive)) continue;
      // One archive that fails does not hold the others; the version it would
      // replace goes on serving.
      await download(archive).catch((err) => (failure ??= err));
    }
  } catch (err) {
    failure = err;
  }
  if (stopped) return;
  if (failure) {
    failures += 1;
    const wait = FAILURE_WAITS_MS[Math.min(failures, FAILURE_WAITS_MS.length) - 1] / MINUTE;
    const why = failure instanceof SourcePausedError ? 'source paused' : failure.message;
    logger.warn(`Timetable not read (${why}): next try in ${wait} min`);
  } else {
    failures = 0;
    const needed = new Set(neededArchives().map(({ name }) => name));
    for (const name of [...held.keys()]) if (!needed.has(name)) held.delete(name);
  }
  await within(saveIndex(), 2_000, '/data').catch(() => {});
  if (!failure) await within(sweep(), DATA_READ_TIMEOUT_MS, '/data').catch(() => {});
}

/**
 * Read the list, then the archives it calls for, when due. Never throws;
 * concurrent callers share one read. @returns {Promise<void>}
 */
export function refreshTimetable() {
  if (stopped) return Promise.resolve();
  if (inFlight) return inFlight;
  const mono = clock.monotonic();
  if (!due(mono)) return Promise.resolve();
  inFlight = readListAndArchives(mono).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** Whether an archive was read for every wanted stop code. */
const covers = (tables) =>
  tables !== undefined && [...wantedCodes].every((c) => tables.codes.has(c));

/**
 * Read an archive at hand for the wanted codes. One that cannot be read (a
 * file gone, cut short, or a /data that does not answer) is dropped, and
 * downloaded again when due.
 */
function extract(name) {
  return queued(async () => {
    const archive = held.get(name);
    if (!archive || covers(archive.tables) || stopped) return;
    try {
      const bytes =
        archive.bytes ??
        (await within(
          Promise.resolve(readData(archiveFile(name))),
          DATA_READ_TIMEOUT_MS,
          archiveFile(name),
        ));
      archive.tables = await readArchive(bytes, name, wantedCodes);
    } catch (err) {
      logger.warn(`Timetable ${name} not read from /data: ${err.code ?? err.message}`);
      if (held.get(name) === archive) held.delete(name);
      noteTimetableDate();
    }
  });
}

/** Read every archive at hand for the wanted codes. */
async function extractHeld() {
  for (const name of [...held.keys()]) await extract(name);
}

/**
 * The service days at hand, each with its tables or null. The archive of the
 * list first; while it is not read yet, the one that covered the day before
 * it goes on serving.
 */
function daysAt(now) {
  const read = [...held.values()].filter(({ tables }) => covers(tables));
  return serviceDays(now).map(({ date, required }) => {
    const archive = archiveOfDay(listed, date);
    const own = archive ? held.get(archive.name) : undefined;
    return {
      date,
      required,
      start: serviceDayStart(date),
      tables: (covers(own?.tables) ? own : archiveOfDay(read, date))?.tables ?? null,
      pending: Boolean(own) && !covers(own.tables),
    };
  });
}

/**
 * The timetable of some stops around now. Waits `maxWaitMs` at most: a first
 * download goes on behind, and serves one of the next reads.
 *
 * @param {Iterable<string>} codes
 * @param {{ now?: number, maxWaitMs?: number }} [options]
 * @returns {Promise<{ days: { date: string, required: boolean, start: number,
 *   tables: Tables | null }[] }>} the required days always have their tables
 * @throws {TimetableError}
 */
export async function timetableFor(codes, { now = clock.now(), maxWaitMs = 10_000 } = {}) {
  for (const code of codes) wantedCodes.add(code);
  const usable = (days) => days.every((day) => day.tables || (!day.required && !day.pending));
  let days = daysAt(now);
  let late = false;
  // The archives at hand first: a download in progress must not hold them.
  const atHand = Promise.resolve(loadPromise).then(extractHeld);
  const upToDate = atHand.then(refreshTimetable).then(extractHeld);
  const deadline = performance.now() + maxWaitMs;
  for (const step of [atHand, upToDate]) {
    if (usable(days)) break;
    const left = Math.max(0, deadline - performance.now());
    await within(step, left, 'timetable').catch(() => (late = true));
    days = daysAt(now);
  }
  upToDate.catch((err) => logger.warn(`Timetable not read: ${err.message}`));
  const missing = days.filter((day) => day.required && !day.tables).map((day) => day.date);
  if (missing.length > 0) {
    throw late
      ? new TimetableError('The timetable is being read', LOADING_MESSAGE)
      : new TimetableError(`No timetable for ${missing.join(', ')}`, MISSING_MESSAGE);
  }
  return { days };
}

/**
 * What a feed says of the timetable in use: when most of its trips are in no
 * archive, a new version came out, and the list is read again early (an hour
 * after the last attempt at most).
 * @param {{ tables: Tables | null }[]} days @param {string[]} tripIds
 */
export function noteFeedTrips(days, tripIds) {
  if (tripIds.length < MIN_FEED_TRIPS) return;
  const unknown = tripIds.filter((id) => !days.some((day) => day.tables?.tripIds.has(id))).length;
  const wasSoon = soon;
  soon = unknown > tripIds.length / 2;
  if (soon && !wasSoon) {
    logger.warn(
      `${unknown} of the ${tripIds.length} trips of the real-time feed are in no timetable: departures show their scheduled time`,
    );
  }
}

/**
 * The publication date of the timetable in use today ("2026-12-23"), or null:
 * the attribution of the data names it. Like `daysAt`, the archive that covered
 * the day before the one of the list goes on serving until that one is read.
 */
export function timetableDate() {
  const { date } = localDay(clock.now());
  const wanted = archiveOfDay(listed, date);
  const inUse = (wanted && held.get(wanted.name)) ?? archiveOfDay([...held.values()], date);
  return inUse?.date.slice(0, 10) ?? null;
}

/** @type {(() => unknown) | null} */
let listener = null;

/**
 * Called when `timetableDate` may have changed; it is up to the listener to
 * compare. @param {(() => unknown) | null} fn
 */
export function setTimetableListener(fn) {
  listener = fn;
}

/** Tell the listener to look at the date. Its errors are its own. */
export function noteTimetableDate() {
  try {
    Promise.resolve(listener?.()).catch(() => {});
  } catch {
    // The status line is best effort.
  }
}

/**
 * Read the state of the previous run. The network is only asked by the first
 * read of a stop (`timetableFor`): without a watched stop, nothing is
 * downloaded. @returns {Promise<string>}
 */
export function startTimetable() {
  stopped = false;
  startedAt = clock.monotonic();
  loadPromise = loadIndex();
  return loadPromise;
}

/**
 * Stop reading and saving; the last save gets at most `maxWaitMs`, never more.
 * @param {number} [maxWaitMs]
 */
export async function stopTimetable(maxWaitMs = 2_000) {
  stopped = true;
  clearTimeout(loadTimer);
  loadTimer = null;
  await within(saveQueue, maxWaitMs, '/data').catch(() => {});
}
