// The timetable of the day: which archive, when it is asked for, what is kept
// in /data, and what a failure shows.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rmdir, writeFile } from 'node:fs/promises';
import {
  addDays,
  archiveOfDay,
  ATTEMPT_FLOOR_MS,
  DATA_TROUBLE_WAIT_MS,
  FAILURE_WAITS_MS,
  gtfsSeconds,
  LIST_CHECK_MS,
  LIST_RETRY_MS,
  LOADING_MESSAGE,
  localDay,
  MAX_ARCHIVE_BYTES,
  MAX_LIST_BYTES,
  MISSING_MESSAGE,
  noteFeedTrips,
  parseList,
  pendingLoadRetryMs,
  readArchive,
  refreshTimetable,
  resetTimetable,
  serviceDays,
  serviceDayStart,
  setTimetableClock,
  setTimetableDir,
  setTimetableReader,
  startTimetable,
  stopTimetable,
  noteTimetableDate,
  setTimetableListener,
  timetableDate,
  TimetableError,
  timetableFor,
} from '../src/api/timetable.js';
import { clearPauses } from '../src/api/http.js';
import { NETWORK } from '../src/network.js';
import {
  ARCHIVE,
  archiveAnswer,
  gtfsZip,
  LIST,
  listPage,
  useTimetable,
} from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';

afterEach(() => restoreFetch());

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// Wednesday 23 December 2026, 14:00 in Poznań.
const NOON = Date.UTC(2026, 11, 23, 13);

/** An archive of the period of its name, with one trip a day at RKAP71. */
function archive(name, trip = `trip-${name.slice(0, 8)}`, time = 15 * 3600) {
  const [first, last] = name.replace('.zip', '').split('_');
  return gtfsZip({
    calendar: [['S', first, last]],
    trips: [{ id: trip, service: 'S', calls: [{ time }] }],
  });
}

const WEEK = '20261220_20261231.zip';

/** The list and the archives, as the server gives them; `calls` in order. */
function server(names, answers = {}) {
  return stubFetch({
    [LIST]: answers.list ?? (() => listPage(names.map((name) => ({ name })))),
    [ARCHIVE]:
      answers.archive ??
      ((url) => {
        const name = names.find((candidate) => url.includes(candidate));
        return name ? archiveAnswer(name, archive(name)) : { status: 500, body: '' };
      }),
  });
}

const asked = (calls) =>
  calls.map(({ url }) => (url.includes(LIST) ? 'list' : /\d{8}_\d{8}/.exec(url)[0]));

/**
 * The module on a /data of its own and on a clock the test moves.
 * @param {import('node:test').TestContext} t
 */
async function open(t, now = NOON) {
  const dir = await useTimetable(t);
  const time = { now, mono: 1_000_000 };
  const restart = async () => {
    await resetTimetable();
    setTimetableClock({ now: () => time.now, monotonic: () => time.mono });
    return startTimetable();
  };
  await restart();
  return {
    dir,
    time,
    restart,
    advance: (ms) => {
      time.now += ms;
      time.mono += ms;
    },
    index: async () => JSON.parse(await readFile(`${dir}/timetable.json`, 'utf8')),
  };
}

const read = (options) => timetableFor(['RKAP71'], options);
const tripsOf = ({ days }) =>
  days.map(({ date, tables }) => [date, tables && [...tables.trips.keys()].join()]);
const refusedWith = (message) => (err) => {
  assert.ok(err instanceof TimetableError);
  assert.deepEqual(err.userMessage, message);
  return true;
};

// --- Days ---------------------------------------------------------------------

test('the service days around an instant: yesterday until 10:00, required until 5:00', () => {
  const at = (hour, minute = 0) => serviceDays(Date.UTC(2026, 11, 24, hour - 1, minute));
  const yesterday = (required) => ({ date: '20261223', required });
  const rest = [
    { date: '20261224', required: true },
    { date: '20261225', required: false },
  ];
  assert.deepEqual(at(0), [yesterday(true), ...rest]);
  assert.deepEqual(at(4, 59), [yesterday(true), ...rest]);
  assert.deepEqual(at(5), [yesterday(false), ...rest]);
  assert.deepEqual(at(9, 59), [yesterday(false), ...rest]);
  assert.deepEqual(at(10), rest);
  assert.deepEqual(localDay(Date.UTC(2026, 11, 23, 23)), { date: '20261224', hour: 0 });
  assert.equal(addDays('20261231', 1), '20270101');
  assert.equal(addDays('20270301', -1), '20270228');
});

test('a service day starts at noon minus 12 hours, the days the clocks change too', () => {
  assert.equal(serviceDayStart('20261224') * 1000, Date.UTC(2026, 11, 23, 23));
  assert.equal(serviceDayStart('20260701') * 1000, Date.UTC(2026, 5, 30, 22));
  // Spring: 23:00 the day before. Autumn: 1:00 (the first one).
  assert.equal(serviceDayStart('20270328') * 1000, Date.UTC(2027, 2, 27, 22));
  assert.equal(serviceDayStart('20271031') * 1000, Date.UTC(2027, 9, 30, 23));
});

test('a GTFS time runs past midnight, and anything else is no time', () => {
  assert.equal(gtfsSeconds('30:32:00'), 30 * 3600 + 32 * 60);
  assert.equal(gtfsSeconds(' 4:05:09 '), 4 * 3600 + 5 * 60 + 9);
  for (const text of ['', undefined, '12:60:00', '12:00:60', '12:00', 'x']) {
    assert.equal(gtfsSeconds(text), null);
  }
});

// --- The list -----------------------------------------------------------------

test('the list is read with its sizes and publication times; other rows are ignored', () => {
  const page = listPage([
    { name: '20261223_20261224.zip', size: '4.5 MB', date: '23.12.2026, 07:48:20' },
    { name: '20261225_20261220.zip' },
    { name: 'readme.zip' },
    { name: '20261221_20261222.zip', date: 'yesterday' },
  ]);
  assert.deepEqual(parseList(page), [
    { name: '20261223_20261224.zip', size: '4.5 MB', date: '2026-12-23 07:48:20' },
  ]);
  assert.deepEqual(parseList('<html>Przerwa techniczna</html>'), []);
});

test('a day takes the archive that starts last, then the one published last', () => {
  const entry = (name, date = '2026-12-01 00:00:00', size = '1 MB') => ({ name, size, date });
  const wide = entry('20261215_20261231.zip', '2026-12-30 00:00:00');
  const early = entry('20261221_20261222.zip');
  const older = entry('20261221_20261226.zip', '2026-12-02 00:00:00');
  const newer = entry('20261221_20261224.zip', '2026-12-03 00:00:00');
  for (const list of [
    [wide, early, older, newer],
    [newer, older, early, wide],
  ]) {
    assert.equal(archiveOfDay(list, '20261220'), wide);
    assert.equal(archiveOfDay(list, '20261221'), newer);
    assert.equal(archiveOfDay(list, '20261224'), newer);
    assert.equal(archiveOfDay(list, '20261226'), older);
    assert.equal(archiveOfDay(list, '20261231'), wide);
    assert.equal(archiveOfDay(list, '20270101'), null);
  }
});

// --- An archive ----------------------------------------------------------------

test('an archive keeps the visits of the watched stops where one can board', async () => {
  const name = '20261221_20261227.zip';
  const bytes = gtfsZip({
    calendar: [
      ['WEEK', '20261221', '20261227', '1111100'],
      ['SUN', '20261221', '20261227', '0000001'],
    ],
    trips: [
      {
        id: 'a',
        service: 'WEEK',
        route: '05',
        headsign: 'Górczyn, pętla',
        direction: 1,
        calls: [
          { time: '24:10:00', sequence: 0 },
          { stop: 'RKAP72', time: '24:12:00', sequence: 1 },
          { stop: 'POGL42', time: '24:15:00', sequence: 2 },
        ],
      },
      { id: 'ends', service: 'WEEK', calls: [{ time: '10:00:00', pickup: 1 }] },
      { id: 'asked', service: 'SUN', calls: [{ time: '11:00:00', pickup: 3, headsign: 'Via' }] },
      { id: 'broken', service: 'WEEK', calls: [{ time: 'soon' }] },
    ],
    files: {
      'calendar_dates.txt':
        'service_id,date,exception_type\r\nWEEK,20261225,2\r\nSUN,20261225,1\r\n',
    },
  });
  const tables = await readArchive(bytes, name, ['RKAP71', 'RKAP72', 'NOPE']);
  assert.deepEqual([...tables.visits.keys()], ['RKAP71', 'RKAP72']);
  assert.deepEqual(tables.visits.get('RKAP71'), [
    { trip: 'a', sequence: 0, time: 24 * 3600 + 600, headsign: '' },
    { trip: 'asked', sequence: 4, time: 11 * 3600, headsign: 'Via' },
  ]);
  assert.deepEqual(tables.trips.get('a'), {
    route: '5',
    headsign: 'Górczyn, pętla',
    directionId: 1,
    service: 'WEEK',
    start: 24 * 3600 + 600,
  });
  assert.equal(tables.trips.has('ends'), false);
  assert.deepEqual([...tables.tripIds], ['a', 'ends', 'asked', 'broken']);
  const days = ['20261220', '20261221', '20261225', '20261226', '20261227', '20261228'];
  const runs = (service) => days.filter((date) => tables.runs(service, date));
  assert.deepEqual(runs('WEEK'), ['20261221'], 'off on the 25th, a holiday');
  assert.deepEqual(runs('SUN'), ['20261225', '20261227']);
  assert.equal(tables.runs('GHOST', '20261221'), false);
});

test('an archive of another period, with an empty table, or not a ZIP is refused', async () => {
  const calendar = [['S', '20261220', '20261225']];
  const trips = [{ id: 'a', service: 'S', calls: [{ time: 0 }] }];
  const refused = (shape, message, name = '20261220_20261225.zip') =>
    assert.rejects(readArchive(gtfsZip({ calendar, trips, ...shape }), name, ['RKAP71']), message);
  await refused({}, /its calendar runs from 20261220 to 20261225/, '20261219_20261225.zip');
  await refused({}, /its calendar runs from/, '20261220_20261226.zip');
  await refused({ trips: [] }, /an empty table/);
  await refused({ files: { 'stops.txt': 'stop_id,stop_code\r\n' } }, /an empty table/);
  await refused({ files: { 'stop_times.txt': undefined } }, /missing from the archive/);
  await assert.rejects(readArchive(Buffer.from('<html>'), WEEK, ['RKAP71']));
});

// --- Reads --------------------------------------------------------------------

test('the archives of the days are read once, dated, and kept in /data', async (t) => {
  const { dir, advance, index } = await open(t);
  const names = ['20261221_20261222.zip', '20261222_20261223.zip', '20261224_20261225.zip'];
  const calls = server(names);
  assert.equal(timetableDate(), null);
  assert.deepEqual(tripsOf(await read()), [
    ['20261223', 'trip-20261222'],
    ['20261224', 'trip-20261224'],
  ]);
  assert.deepEqual(asked(calls), ['list', '20261222_20261223', '20261224_20261225']);
  assert.equal(calls[0].url, NETWORK.gtfs.listUrl);
  assert.equal(calls[1].url, NETWORK.gtfs.archiveUrl(names[1]));
  assert.match(calls[1].headers['User-Agent'], /^gladys-poznan-transit\//);
  assert.equal(timetableDate(), '2026-12-23');
  assert.deepEqual((await readdir(dir)).sort(), [
    `gtfs-${names[1]}`,
    `gtfs-${names[2]}`,
    'timetable.json',
  ]);
  const saved = await index();
  assert.equal(saved.attemptedAt, NOON);
  assert.equal(saved.checkedAt, NOON);
  assert.deepEqual(
    saved.held.map(({ name }) => name),
    names.slice(1),
  );
  // Nothing more for three hours, then the list alone: nothing changed.
  advance(LIST_CHECK_MS - 1);
  await read();
  await refreshTimetable();
  assert.equal(calls.length, 3);
  advance(1);
  await refreshTimetable();
  assert.deepEqual(asked(calls).slice(3), ['list']);
});

test('the date is the one of the archive in use, and each change is told', async (t) => {
  const { advance, restart } = await open(t);
  const dates = [];
  setTimetableListener(() => dates.push(timetableDate()));
  t.after(() => setTimetableListener(null));
  let rows = [{ name: '20261220_20261225.zip', date: '20.12.2026, 08:00:00' }];
  let down = false;
  server([], {
    list: () => listPage(rows),
    archive: (url) => {
      const name = rows.map((row) => row.name).find((candidate) => url.includes(candidate));
      return down ? { status: 404, body: '' } : archiveAnswer(name, archive(name));
    },
  });
  await read();
  assert.equal(dates.at(-1), '2026-12-20');
  // A newer archive that cannot be read yet: the one before it still serves.
  rows = [...rows, { name: '20261223_20261224.zip', date: '23.12.2026, 07:48:20' }];
  down = true;
  advance(LIST_CHECK_MS);
  await refreshTimetable();
  assert.equal(timetableDate(), '2026-12-20');
  down = false;
  advance(FAILURE_WAITS_MS[0]);
  await refreshTimetable();
  assert.equal(dates.at(-1), '2026-12-23');
  // A restart tells it from /data, before any read.
  dates.length = 0;
  await restart();
  assert.deepEqual(dates, ['2026-12-23']);
  // A listener that throws harms nothing.
  setTimetableListener(() => {
    throw new Error('status');
  });
  noteTimetableDate();
});

test('a trip keeps its scheduled start, at whichever stop it is watched', async () => {
  const calls = [
    { stop: 'POGL01', sequence: 1, time: 3600 },
    { stop: 'RKAP71', sequence: 2, time: 4200 },
    { stop: 'RKAP71', sequence: 8, time: 5000 },
  ];
  const trips = ['a', 'b'].map((id, i) => ({
    id,
    service: 'S',
    calls: calls.map((call) => ({ ...call, time: call.time + i * 60 })),
  }));
  const zip = gtfsZip({ calendar: [['S', '20261220', '20261225']], trips });
  const tables = await readArchive(zip, '20261220_20261225.zip', ['RKAP71']);
  assert.equal(tables.trips.get('a').start, 3600);
  assert.equal(tables.trips.get('b').start, 3660);
});

test('an archive published again is downloaded again, and the old ones are removed', async (t) => {
  const { dir, advance } = await open(t);
  let date = '23.12.2026, 07:48:20';
  let names = [WEEK];
  const calls = server(names, {
    list: () => listPage(names.map((name) => ({ name, date }))),
    archive: (url) => {
      const name = names.find((candidate) => url.includes(candidate));
      return archiveAnswer(name, archive(name));
    },
  });
  await writeFile(`${dir}/gtfs-20250101_20250102.zip`, 'old');
  await writeFile(`${dir}/gtfs-${WEEK}.tmp`, 'cut short');
  await writeFile(`${dir}/mine.txt`, 'kept');
  await read();
  assert.deepEqual((await readdir(dir)).sort(), [`gtfs-${WEEK}`, 'mine.txt', 'timetable.json']);
  date = '23.12.2026, 12:00:00';
  advance(LIST_CHECK_MS);
  await refreshTimetable();
  assert.equal(calls.length, 4);
  names = ['20261223_20261228.zip'];
  advance(LIST_CHECK_MS);
  await refreshTimetable();
  assert.deepEqual(tripsOf(await read())[0], ['20261223', 'trip-20261223']);
  assert.deepEqual((await readdir(dir)).sort(), [
    'gtfs-20261223_20261228.zip',
    'mine.txt',
    'timetable.json',
  ]);
});

test('the wrong archive under the right name is a failure, never a timetable', async (t) => {
  const { advance } = await open(t);
  const other = '20261201_20261210.zip';
  // An unknown name answers 200 with another archive.
  let bytes = archive(other);
  const calls = server([WEEK], { archive: () => archiveAnswer(other, bytes) });
  await assert.rejects(read(), refusedWith(MISSING_MESSAGE));
  assert.equal(timetableDate(), null);
  // Its name alone is enough, whatever its calendar says.
  bytes = archive(WEEK);
  advance(FAILURE_WAITS_MS[0]);
  await assert.rejects(read(), refusedWith(MISSING_MESSAGE));
  assert.equal(calls.length, 4);
});

test('the wrong archive without a name is known by its calendar', async (t) => {
  await open(t);
  server([WEEK], {
    archive: () => ({ status: 200, body: new Uint8Array(archive('20261201_20261210.zip')) }),
  });
  await assert.rejects(read(), refusedWith(MISSING_MESSAGE));
});

test('an archive without end is dropped at its bound', async (t) => {
  await open(t);
  server([WEEK]);
  const served = globalThis.fetch;
  const chunk = new Uint8Array(1024 * 1024);
  const most = 2 * MAX_ARCHIVE_BYTES;
  let sent = 0;
  globalThis.fetch = async (url, options) => {
    if (!String(url).includes(ARCHIVE)) return served(url, options);
    return new Response(
      new ReadableStream({
        pull(controller) {
          sent += chunk.length;
          controller.enqueue(chunk);
          if (sent >= most) controller.close();
        },
      }),
    );
  };
  await assert.rejects(read(), refusedWith(MISSING_MESSAGE));
  assert.ok(sent > MAX_ARCHIVE_BYTES && sent < MAX_ARCHIVE_BYTES + 4 * chunk.length, `${sent}`);
});

test('one archive that fails does not hold the others', async (t) => {
  const { advance } = await open(t);
  const names = ['20261220_20261223.zip', '20261224_20261226.zip'];
  let broken = names[0];
  const calls = server(names, {
    archive: (url) => {
      const name = names.find((candidate) => url.includes(candidate));
      return name === broken ? { status: 404, body: '' } : archiveAnswer(name, archive(name));
    },
  });
  await assert.rejects(read(), refusedWith(MISSING_MESSAGE));
  assert.equal(calls.length, 3);
  // Only the missing one is asked again.
  broken = null;
  advance(FAILURE_WAITS_MS[0]);
  assert.equal(tripsOf(await read())[1][1], 'trip-20261224');
  assert.deepEqual(asked(calls).slice(3), ['list', '20261220_20261223']);
});

test('a page without an archive, or too big, is a failure', async (t) => {
  const { advance, index } = await open(t);
  let page = '<html>Przerwa techniczna</html>';
  server([WEEK], { list: () => page });
  await assert.rejects(read(), refusedWith(MISSING_MESSAGE));
  page = listPage([{ name: WEEK }]) + ' '.repeat(MAX_LIST_BYTES);
  advance(FAILURE_WAITS_MS[0]);
  await assert.rejects(read(), refusedWith(MISSING_MESSAGE));
  assert.equal((await index()).failures, 2);
});

test('failures: 2, 5, 15 then 60 minutes, and what was read goes on serving', async (t) => {
  const { advance, index } = await open(t);
  let down = false;
  const calls = server([WEEK], {
    list: () => (down ? { status: 404, body: '' } : listPage([{ name: WEEK }])),
  });
  await read();
  down = true;
  advance(LIST_CHECK_MS);
  await refreshTimetable();
  assert.equal(calls.length, 3);
  assert.deepEqual(
    FAILURE_WAITS_MS,
    [2, 5, 15, 60].map((minutes) => minutes * MINUTE),
  );
  for (const wait of [...FAILURE_WAITS_MS, 60 * MINUTE]) {
    const before = calls.length;
    advance(wait - 1);
    await refreshTimetable();
    assert.equal(calls.length, before, `${wait / MINUTE} min`);
    advance(1);
    await refreshTimetable();
    assert.equal(calls.length, before + 1, `${wait / MINUTE} min`);
  }
  assert.equal((await read()).days[0].tables.trips.size, 1);
  assert.equal((await index()).failures, 6);
  // One good read, and the normal pace is back.
  down = false;
  advance(60 * MINUTE);
  await refreshTimetable();
  assert.equal((await index()).failures, 0);
});

test('a source in pause (5xx, Retry-After) is not asked by the timetable either', async (t) => {
  t.after(() => clearPauses());
  const { advance } = await open(t);
  const calls = server([WEEK], {
    list: () => ({ status: 503, body: '', headers: { 'Retry-After': '3600' } }),
  });
  await assert.rejects(read(), refusedWith(MISSING_MESSAGE));
  const before = calls.length;
  advance(FAILURE_WAITS_MS[0]);
  await refreshTimetable();
  assert.equal(calls.length, before);
});

test('a day no archive covers: the list is read again an hour later', async (t) => {
  const { advance } = await open(t);
  const names = ['20261220_20261223.zip'];
  const calls = server(names);
  assert.deepEqual(tripsOf(await read())[1], ['20261224', null]);
  advance(LIST_RETRY_MS - 1);
  await refreshTimetable();
  assert.equal(calls.length, 2);
  names.push('20261224_20261224.zip');
  advance(1);
  await refreshTimetable();
  assert.equal(tripsOf(await read())[1][1], 'trip-20261224');
});

test('at midnight the archive of the new day is asked at once', async (t) => {
  const { time, advance } = await open(t, NOON + 9.5 * HOUR);
  const names = ['20261220_20261224.zip', '20261225_20261226.zip'];
  const calls = server(names);
  await read();
  assert.equal(calls.length, 2);
  advance(HOUR);
  assert.equal(localDay(time.now).date, '20261224');
  // Tomorrow is not awaited: it is read behind the board of today.
  await read();
  await refreshTimetable();
  // Known from the list, not at hand: the 2 min floor only.
  assert.deepEqual(asked(calls).slice(2), ['list', '20261225_20261226']);
});

test('a feed of unknown trips has the list read again an hour after the last attempt', async (t) => {
  const { advance } = await open(t);
  const calls = server([WEEK]);
  const { days } = await read();
  const trips = (unknown, known) => [
    ...Array.from({ length: unknown }, (_, index) => `new-${index}`),
    ...Array.from({ length: known }, () => 'trip-20261220'),
  ];
  // Small feeds say nothing, half of it neither.
  noteFeedTrips(days, trips(19, 0));
  advance(LIST_RETRY_MS);
  await refreshTimetable();
  assert.equal(calls.length, 2);
  noteFeedTrips(days, trips(10, 10));
  await refreshTimetable();
  assert.equal(calls.length, 2);
  noteFeedTrips(days, trips(11, 9));
  await refreshTimetable();
  assert.equal(calls.length, 3);
  // Still unknown: an hour again, not at each read.
  noteFeedTrips(days, trips(20, 0));
  advance(LIST_RETRY_MS - 1);
  await refreshTimetable();
  assert.equal(calls.length, 3);
  // Known again: the normal pace.
  noteFeedTrips(days, trips(0, 20));
  advance(1);
  await refreshTimetable();
  assert.equal(calls.length, 3);
});

test('two attempts are never closer than 2 minutes, and concurrent ones are one', async (t) => {
  const { advance, dir } = await open(t);
  const calls = server([WEEK]);
  await Promise.all([read(), read(), refreshTimetable()]);
  assert.equal(calls.length, 2);
  // The file at hand is damaged, then a stop is added: dropped, asked again.
  await writeFile(`${dir}/gtfs-${WEEK}`, 'damaged');
  advance(ATTEMPT_FLOOR_MS - 1);
  await assert.rejects(timetableFor(['POGL42']), refusedWith(MISSING_MESSAGE));
  assert.equal(calls.length, 2);
  advance(1);
  await timetableFor(['POGL42']);
  assert.equal(calls.length, 4);
});

test('a wall clock set back changes neither the pace nor the failures', async (t) => {
  const { time } = await open(t);
  const calls = server([WEEK]);
  await read();
  time.now -= 24 * HOUR;
  time.mono += LIST_CHECK_MS - 1;
  await refreshTimetable();
  assert.equal(calls.length, 2);
  time.mono += 1;
  await refreshTimetable();
  assert.equal(calls.length, 3);
});

test('a slow download does not hold the read: "being read", then it serves', async (t) => {
  let answer;
  const answers = new Promise((resolve) => (answer = resolve));
  // Before the reset of the module, which waits for the download: a failure
  // of this test must not hang.
  t.after(() => answer());
  await open(t);
  let asking;
  const asks = new Promise((resolve) => (asking = resolve));
  server([WEEK]);
  const served = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes(ARCHIVE)) {
      asking();
      await answers;
    }
    return served(url, options);
  };
  await assert.rejects(read({ maxWaitMs: 50 }), refusedWith(LOADING_MESSAGE));
  await asks;
  answer();
  await refreshTimetable();
  assert.equal((await read({ maxWaitMs: 5000 })).days[0].tables.trips.size, 1);
});

test('a download that hangs does not hold a stop added meanwhile', async (t) => {
  let release;
  const hangs = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  const { advance } = await open(t);
  const names = ['20261220_20261224.zip'];
  server(names);
  await read();
  // A version published again hangs; the one at hand goes on serving.
  let asking;
  const asks = new Promise((resolve) => (asking = resolve));
  const served = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes(LIST)) {
      return new Response(listPage([{ name: names[0], size: '9 MB' }]));
    }
    asking();
    await hangs;
    return served(url, options);
  };
  advance(LIST_CHECK_MS);
  const refreshing = refreshTimetable();
  await asks;
  const { days } = await timetableFor(['POGL42'], { maxWaitMs: 5000 });
  assert.ok(days[0].tables.codes.has('POGL42'));
  release();
  await refreshing;
});

// --- /data --------------------------------------------------------------------

test('a restart downloads nothing again, and an attempt cut short is remembered', async (t) => {
  const { advance, restart } = await open(t);
  const calls = server([WEEK]);
  await read();
  advance(MINUTE);
  assert.equal(await restart(), 'read');
  assert.equal(timetableDate(), '2026-12-23');
  assert.equal((await read()).days[0].tables.trips.size, 1);
  assert.equal(calls.length, 2);
  // The three hours go on from the first run.
  advance(LIST_CHECK_MS - MINUTE - 1);
  await refreshTimetable();
  assert.equal(calls.length, 2);
  advance(1);
  await refreshTimetable();
  assert.equal(calls.length, 3);
});

test('the attempt is dated in /data before the request', async (t) => {
  const { index } = await open(t);
  let dated;
  server([WEEK], { list: () => listPage([{ name: WEEK }]) });
  const served = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    dated ??= await index();
    return served(url, options);
  };
  await read();
  assert.equal(dated.attemptedAt, NOON);
  assert.equal(dated.checkedAt, null);
});

test('a restart loop on a failing source keeps the pauses', async (t) => {
  const { advance, restart } = await open(t);
  const calls = server([WEEK], { list: () => ({ status: 404, body: '' }) });
  await assert.rejects(read());
  for (let run = 0; run < 3; run += 1) {
    advance(10_000);
    assert.equal(await restart(), 'read');
    await assert.rejects(read(), refusedWith(MISSING_MESSAGE));
  }
  assert.equal(calls.length, 1);
  advance(FAILURE_WAITS_MS[0]);
  await assert.rejects(read());
  assert.equal(calls.length, 2);
  // The second failure in a row: the longer wait is kept as well.
  await restart();
  advance(FAILURE_WAITS_MS[1] - 1);
  await assert.rejects(read());
  assert.equal(calls.length, 2);
  advance(1);
  await assert.rejects(read());
  assert.equal(calls.length, 3);
});

test('an invalid file in /data is ignored and rewritten; a time in the future too', async (t) => {
  const { dir, restart, index } = await open(t);
  assert.equal(await restart(), 'absent');
  const good = { version: 1, attemptedAt: NOON, checkedAt: NOON, failures: 0 };
  for (const content of [
    '{"version":1,',
    'null',
    JSON.stringify({ ...good, listed: [], held: [{ name: '../../etc', size: '', date: '' }] }),
    JSON.stringify({ ...good, listed: 'x', held: [] }),
    JSON.stringify({ ...good, listed: [], held: [], more: 'x'.repeat(300_000) }),
  ]) {
    await writeFile(`${dir}/timetable.json`, content);
    assert.equal(await restart(), 'invalid', content.slice(0, 40));
  }
  await writeFile(
    `${dir}/timetable.json`,
    JSON.stringify({ ...good, attemptedAt: NOON + HOUR, listed: [], held: [] }),
  );
  assert.equal(await restart(), 'read');
  const calls = server([WEEK]);
  await read();
  assert.equal(calls.length, 2);
  assert.equal((await index()).attemptedAt, NOON);
});

test('/data unreadable at start: read again on its own timer, nothing asked for 10 min', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { advance, restart } = await open(t);
  const calls = server([WEEK]);
  let reads = 0;
  const failing = () => {
    reads += 1;
    return Promise.reject(Object.assign(new Error('io'), { code: 'EIO' }));
  };
  await resetTimetable();
  setTimetableReader(failing);
  setTimetableClock({ now: () => NOON, monotonic: () => 0 });
  assert.equal(await startTimetable(), 'unreadable');
  const settle = async () => {
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  for (const wait of [10, 20, 40, 80, 160, 300, 300]) {
    assert.equal(pendingLoadRetryMs(), wait * 1000);
    const before = reads;
    t.mock.timers.tick(wait * 1000);
    await settle();
    assert.equal(reads, before + 1);
  }
  await refreshTimetable();
  assert.equal(calls.length, 0);
  setTimetableClock({ now: () => NOON, monotonic: () => DATA_TROUBLE_WAIT_MS - 1 });
  await refreshTimetable();
  assert.equal(calls.length, 0);
  setTimetableClock({ now: () => NOON, monotonic: () => DATA_TROUBLE_WAIT_MS });
  await refreshTimetable();
  assert.equal(calls.length, 2);
  // Readable again: no timer left.
  t.mock.timers.reset();
  advance(0);
  await restart();
  assert.equal(pendingLoadRetryMs(), null);
});

test('/data that never answers is given up after 10 s, not waited for', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await open(t);
  await resetTimetable();
  setTimetableReader(() => new Promise(() => {}));
  const starting = startTimetable();
  t.mock.timers.tick(10_000);
  assert.equal(await starting, 'unreadable');
  t.mock.timers.reset();
});

test('/data that refuses the writes: nothing asked for 10 min, then served from memory', async (t) => {
  const { dir, advance } = await open(t);
  const calls = server([WEEK]);
  // A file where the folder should be: every write fails.
  await writeFile(`${dir}/file`, '');
  setTimetableDir(`${dir}/file`);
  await assert.rejects(read(), refusedWith(MISSING_MESSAGE));
  assert.equal(calls.length, 0);
  advance(DATA_TROUBLE_WAIT_MS - 1);
  await assert.rejects(read(), refusedWith(MISSING_MESSAGE));
  assert.equal(calls.length, 0);
  advance(1);
  assert.equal((await read()).days[0].tables.trips.size, 1);
  assert.equal(calls.length, 2);
  // Another stop: read from the bytes in memory.
  const { days } = await timetableFor(['POGL42']);
  assert.ok(days[0].tables.codes.has('POGL42'));
  assert.equal(calls.length, 2);
});

test('an archive /data could not take is not promised to the next run', async (t) => {
  const { dir, index, restart, advance } = await open(t);
  const calls = server([WEEK]);
  // A folder where the archive is written first: it alone fails.
  await mkdir(`${dir}/gtfs-${WEEK}.tmp`);
  assert.equal((await read()).days[0].tables.trips.size, 1);
  assert.deepEqual((await index()).held, []);
  await rmdir(`${dir}/gtfs-${WEEK}.tmp`);
  await restart();
  advance(ATTEMPT_FLOOR_MS);
  assert.equal((await read()).days[0].tables.trips.size, 1);
  assert.equal(calls.length, 4);
  assert.equal((await index()).held.length, 1);
});

test('stopped, or not started, nothing is read, written nor asked', async (t) => {
  const { dir } = await open(t);
  const calls = server([WEEK]);
  await stopTimetable();
  await refreshTimetable();
  await assert.rejects(read(), refusedWith(MISSING_MESSAGE));
  assert.equal(calls.length, 0);
  assert.deepEqual(await readdir(dir), []);
  // Nothing was attempted either: started again, it reads at once.
  await startTimetable();
  await refreshTimetable();
  assert.equal(calls.length, 2);
});

test('a stop during the read of the list leaves the archives alone', async (t) => {
  const { dir } = await open(t);
  const calls = server([WEEK]);
  const served = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    await stopTimetable();
    return served(url, options);
  };
  await refreshTimetable();
  assert.equal(calls.length, 1);
  assert.deepEqual(await readdir(dir), ['timetable.json']);
});
