// -----------------------------------------------------------------------------
// The operator's real-time client: the departures (timetable and delays), the
// shared feed cache, the refusals.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { normalizeConfig } from '../src/config.js';
import {
  clearRealtimeCache,
  boardFromFeed,
  delayAt,
  fetchDepartures,
  getTripUpdates,
  realtimeErrorFor,
  RealtimeApiError,
  redact,
  setPolledStops,
  STALE_FEED_MAX_MS,
  FEED_REBUILD_MS,
  DEAD_FEED_SECONDS,
  MAX_DELAY_SECONDS,
  MAX_REPORT_LAG_SECONDS,
  MAX_START_GAP_SECONDS,
  MIN_DELAY_SECONDS,
} from '../src/api/realtime.js';
import {
  clearPollSchedule,
  dueForRead,
  readFailed,
  readFloorMs,
} from '../src/devices/pollSchedule.js';
import { GtfsRealtimeDecodeError } from '../src/api/gtfsRealtime.js';
import { clearPauses, pausedFor, PAUSE_MIN_MS, request } from '../src/api/http.js';
import { NETWORK } from '../src/network.js';
import {
  localDay,
  MISSING_MESSAGE,
  readArchive,
  serviceDayStart,
  setTimetableClock,
  setTimetableReader,
} from '../src/api/timetable.js';
import { departureCrossings } from '../src/scenes/triggers.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';
import {
  ARCHIVE,
  archiveAnswer,
  FEED,
  gtfsZip,
  LIST,
  listPage,
  tripFeed,
  useTimetable,
  world,
} from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';

// Wednesday 23 December 2026, 14:00 in Poznań.
const NOW_MS = Date.UTC(2026, 11, 23, 13);
const NOW = NOW_MS / 1000;

const config = normalizeConfig({ stops: 'RKAP71, RKAP71@13, POGL42' });

/** The sources: two trams at RKAP71, a bus at POGL42. */
const DEPARTURES = [
  { minutes: 10, route: '5', delay: 200, id: 'late' },
  { minutes: 2, route: '13', headsign: 'Starołęka', id: 'soon' },
  { minutes: 1, stop: 'POGL42', route: '171', id: 'bus' },
];
const sources = (options) => world(NOW_MS, DEPARTURES, options);

/** A timetable on the clock of the suite. */
async function ready(t) {
  await useTimetable(t);
  setTimetableClock({ now: () => NOW_MS });
}

const at = (mono = 0) => ({ now: NOW_MS, mono });
const feedReads = (calls) => calls.filter((call) => call.url.includes(FEED)).length;

beforeEach(() => clearRealtimeCache());
afterEach(() => restoreFetch());

// --- The board ----------------------------------------------------------------

test('departures: the timetable moved by the delays, named, sorted and filtered', async (t) => {
  await ready(t);
  stubFetch(
    world(NOW_MS, [
      ...DEPARTURES,
      { minutes: 4, route: '5', canceled: true, id: 'canceled' },
      { minutes: 6, route: '5', delay: null, id: 'silent' },
      { minutes: -3, route: '5', id: 'left' },
      { minutes: -3, route: '5', delay: 300, id: 'later' },
    ]),
  );
  const [stop, only13, bus] = config.watched.stops;
  const board = await fetchDepartures(config, stop, at());
  assert.deepEqual(
    board.map(({ tripId, route, headsign, minutes, delaySeconds, realtime }) => [
      tripId,
      route,
      headsign,
      minutes,
      delaySeconds,
      realtime,
    ]),
    [
      ['20261223_soon', '13', 'Starołęka', 2, 0, true],
      // Scheduled 3 minutes ago, 5 minutes late: still to come.
      ['20261223_later', '5', 'Górczyn', 2, 300, true],
      // The feed says nothing of it: its scheduled time.
      ['20261223_silent', '5', 'Górczyn', 6, undefined, false],
      ['20261223_late', '5', 'Górczyn', 13, 200, true],
    ],
  );
  assert.equal(board[0].directionId, 0);
  assert.equal(board[0].time, NOW + 120);
  assert.deepEqual(
    (await fetchDepartures(config, only13, at())).map(({ tripId }) => tripId),
    ['20261223_soon'],
  );
  assert.deepEqual(
    (await fetchDepartures(config, bus, at())).map(({ route, minutes }) => [route, minutes]),
    [['171', 1]],
  );
});

const word = (updates, sequence) => delayAt({ updates }, sequence);
const update = (stopSequence, delay, relationship = 0) => ({ stopSequence, delay, relationship });

test('the delay of a stop is the one of the last update at or before it', () => {
  assert.deepEqual(word([update(3, 60)], 3), { delay: 60 });
  assert.deepEqual(word([update(3, 60)], 9), { delay: 60 });
  assert.deepEqual(word([update(3, 60), update(7, 90), update(9, 0)], 8), { delay: 90 });
  assert.deepEqual(word([update(7, 90), update(3, 60)], 8), { delay: 90 }, 'in any order');
  // The vehicle is past the stop.
  assert.deepEqual(word([update(4, 60)], 3), { gone: true });
  // Nothing said.
  assert.equal(word([], 3), null);
  assert.equal(word([update(undefined, 60)], 3), null);
  assert.equal(word([update(2, undefined)], 3), null);
  assert.equal(word([update(2, 60, 2)], 3), null, 'NO_DATA');
  // A skipped stop, and only that one.
  assert.deepEqual(word([update(3, 60, 1)], 3), { skipped: true });
  assert.deepEqual(word([update(3, 60, 1)], 4), { delay: 60 });
});

test('a delay out of bounds is no delay, and the first stop is never left early', () => {
  for (const place of [0, 2]) {
    assert.deepEqual(word([update(place, MAX_DELAY_SECONDS)], 3), { delay: MAX_DELAY_SECONDS });
    assert.equal(word([update(place, MAX_DELAY_SECONDS + 1)], 3), null);
    assert.equal(word([update(place, MIN_DELAY_SECONDS - 1)], 3), null);
  }
  assert.deepEqual(word([update(2, MIN_DELAY_SECONDS)], 3), { delay: MIN_DELAY_SECONDS });
  assert.deepEqual(word([update(0, -400)], 0), { delay: 0 });
  assert.deepEqual(word([update(0, -400)], 5), { delay: 0 });
  assert.deepEqual(word([update(1, -40)], 5), { delay: -40 });
});

test('a vehicle at the first stop is late by the time gone by since its start', () => {
  const at = (delay, sinceStart, place = 0) =>
    delayAt({ updates: [update(place, delay)] }, 5, { sinceStart }).delay;
  // The feed is half a minute behind: the vehicle has not left yet.
  assert.equal(at(600, 630), 630);
  assert.equal(at(-20, 10), 10);
  assert.equal(at(-400, -370), 0);
  // The report is ahead of the clock by a few seconds: kept.
  assert.equal(at(600, 595), 600);
  // Two minutes at most: an older report says nothing of now.
  assert.equal(at(600, 600 + MAX_REPORT_LAG_SECONDS + 1), 600 + MAX_REPORT_LAG_SECONDS);
  // On its way, the vehicle has the delay it reports.
  assert.equal(at(600, 2000, 1), 600);
});

/** The day of `boardFromFeed`, from an archive read for RKAP71. */
async function dayOf(date, trips, codes = ['RKAP71']) {
  const name = `${date}_${date}.zip`;
  const tables = await readArchive(gtfsZip({ calendar: [['S', date, date]], trips }), name, codes);
  return { date, required: true, start: serviceDayStart(date), tables, pending: false };
}
const run = (id, time, more = {}) => ({ id, service: 'S', calls: [{ time, ...more }] });
const stop71 = { id: 'RKAP71', routes: [] };
const minutesOf = (board) => board.map(({ tripId, minutes }) => [tripId, minutes]);

/** A trip that starts at 16:00 at RKAP71 and calls at POGL42 20 minutes later. */
const START = 16 * 3600;
const LATE = {
  id: 'late',
  service: 'S',
  calls: [
    { stop: 'RKAP71', sequence: 0, time: START },
    { stop: 'POGL42', sequence: 9, time: START + 20 * 60 },
  ],
};
/** The boards of its two stops, `seconds` after its start, the feed `age` old. */
async function lateBoards() {
  const days = [await dayOf('20261223', [LATE], ['RKAP71', 'POGL42'])];
  return (seconds, updates, { age = 0, more = [] } = {}) => {
    const now = days[0].start + START + seconds;
    const trips = [updates, ...more].filter(Boolean).map((of) => ({ tripId: 'late', updates: of }));
    return ['RKAP71', 'POGL42'].map((id) =>
      boardFromFeed({ timestamp: now - age, trips }, { days }, { id, routes: [] }, now),
    );
  };
}
const shown = (board) => board.map(({ minutes, realtime }) => `${realtime ? '' : '~'}${minutes}`);

test('a departure held at the first stop never vanishes nor goes back to the timetable', async () => {
  const boards = await lateBoards();
  // The report is 30 s old at every read, as in the real feed.
  for (const late of [60, 599, 601, 900, 1200, 1300, 2507, 3500]) {
    const [first, next] = boards(late, [update(0, late - 30)]);
    assert.deepEqual([shown(first), shown(next)], [['0'], ['20']], `${late} s`);
  }
});

test('a held departure starts no scene, and leaves without a jump', async () => {
  const boards = await lateBoards();
  const fired = [];
  const followed = [new Map(), new Map()];
  let before;
  const see = (now) => {
    now.forEach((board, i) => fired.push(...departureCrossings(followed[i], board)));
    before = now;
  };
  see(boards(0, [update(0, -30)]));
  // Held 45 minutes, read every minute with a report 23 to 32 s old.
  for (let s = 60; s <= 2700; s += 60) see(boards(s, [update(0, s - 23 - (s % 10))]));
  see(boards(2705, [update(0, 2680)]));
  assert.deepEqual(shown(before[1]), ['20']);
  // It moves off: gone from the first stop, the same wait at the next one.
  see(boards(2740, [update(1, 2705)]));
  assert.deepEqual(before.map(shown), [[], ['19']]);
  assert.deepEqual(fired, []);
});

test('until its hour a vehicle is at the first stop, wherever the feed puts it', async () => {
  // Seen on 2026-12-30: 16 minutes at stop 1 or 17, the delay of the first stop.
  const boards = await lateBoards();
  for (const place of [0, 1, 9, 10, 17]) {
    const fired = [];
    const followed = [new Map(), new Map()];
    // Read every minute, the report half a minute old.
    for (let left = 1200; left >= 0; left -= 60) {
      const now = boards(-left, [update(place, -left - 30)], { age: 30 });
      const minutes = left / 60;
      // More than 15 minutes early, the feed says nothing of it.
      const tracked = left + 30 > 900 ? '~' : '';
      assert.deepEqual(
        now.map(shown),
        [[`${tracked}${minutes}`], [`${tracked}${minutes + 20}`]],
        `stop ${place}, ${minutes} min before`,
      );
      now.forEach((board, i) => {
        for (const { threshold, tracking, departure } of departureCrossings(followed[i], board)) {
          if (tracking === 'live') fired.push([i, threshold, departure.minutes]);
        }
      });
    }
    // Each mark at its minute, at the first stop only. It is tracked from 14
    // minutes before.
    assert.deepEqual(
      fired,
      [[0, 15, 14], ...[10, 5, 3, 2, 1].map((threshold) => [0, threshold, threshold])],
      `stop ${place}`,
    );
  }
});

test('the hour of a departure is the one of the feed, which is behind', async () => {
  const boards = await lateBoards();
  // Written 10 s before the hour, read 20 s after it: the vehicle was waiting.
  for (const place of [0, 1, 10]) {
    const now = boards(20, [update(place, -10)], { age: 30 });
    assert.deepEqual(now.map(shown), [['0'], ['20']], `stop ${place}`);
  }
  // A minute later it is on its way.
  assert.deepEqual(boards(90, [update(1, 0)], { age: 30 }).map(shown), [[], ['18']]);
  // Our clock is late: the feed was written after the hour.
  assert.deepEqual(boards(-10, [update(1, 5)], { age: -60 }).map(shown), [[], ['20']]);
  // One that left a minute and a half early is known to be gone at the hour.
  assert.deepEqual(boards(-1, [update(1, -90)]).map(shown), [['0'], ['20']]);
  assert.deepEqual(boards(0, [update(1, -90)]).map(shown), [[], ['18']]);
});

test('late, a vehicle has not left while its delay is the time since its start', async () => {
  const boards = await lateBoards();
  // Seen on 2026-12-30, route 189: 288 s after its hour, at stop 13 with a delay
  // of 281 s; at stop 3 two minutes later.
  assert.deepEqual(boards(288, [update(13, 281)], { age: 7 }).map(shown), [['0'], ['20']]);
  // At stop 1, as most of the late ones: on its way if it left since.
  assert.deepEqual(boards(288, [update(1, 281)], { age: 7 }).map(shown), [['0'], ['19']]);
  // The bound, on the clock of the feed.
  const first = (delay, options) => shown(boards(630, [update(1, delay)], options)[0]);
  assert.deepEqual(first(600 - MAX_START_GAP_SECONDS, { age: 30 }), ['0']);
  assert.deepEqual(first(599 - MAX_START_GAP_SECONDS, { age: 30 }), []);
  // With another vehicle on its way, it may be one that only takes over later.
  assert.deepEqual(first(600, { age: 30, more: [[update(3, 60)]] }), []);
  // Held ten minutes, then gone: no scene, no jump.
  const fired = [];
  const followed = [new Map(), new Map()];
  const see = (...of) => {
    const now = boards(...of);
    now.forEach((board, i) => fired.push(...departureCrossings(followed[i], board)));
    return now.map(shown);
  };
  for (let s = 30; s <= 600; s += 60) {
    const [stop0, stop9] = see(s, [update(1, s - 35)], { age: 30 });
    assert.deepEqual([stop0, stop9], [['0'], ['19']], `${s} s`);
  }
  assert.deepEqual(see(690, [update(1, 595)], { age: 30 }), [[], ['18']]);
  assert.deepEqual(fired, []);
});

test('two vehicles that wait for the same departure are at the first stop', async () => {
  // Seen on 2026-12-30, route 174: one of them stopped reporting.
  const boards = await lateBoards();
  const both = [[update(1, -626)], [update(17, -181)]];
  for (const [one, other] of [both, both.toReversed()]) {
    assert.deepEqual(boards(-180, one, { more: [other] }).map(shown), [['3'], ['23']]);
  }
});

test('a vehicle over an hour late runs no trip: neither its time nor the timetable', async () => {
  // POGL42 comes 80 minutes after the start: its scheduled time is still ahead.
  const far = { ...LATE, calls: [LATE.calls[0], { ...LATE.calls[1], time: START + 80 * 60 }] };
  const days = [await dayOf('20261223', [far], ['POGL42'])];
  const board = (seconds, updates) =>
    shown(
      boardFromFeed(
        { trips: [{ tripId: 'late', updates }] },
        { days },
        { id: 'POGL42', routes: [] },
        days[0].start + START + seconds,
      ),
    );
  assert.deepEqual(board(3600, [update(0, 3600)]), ['80']);
  for (const place of [0, 3]) assert.deepEqual(board(3700, [update(place, 3690)]), []);
  // Left on the run of the day before: today's is the one of the timetable.
  assert.deepEqual(board(-600, [update(0, 85_800)]), ['~90']);
  // Another vehicle runs the trip: the stray one hides nothing.
  assert.deepEqual(board(3700, [update(0, 3690), update(4, 120)]), ['20']);
});

test('two vehicles on a trip: the next one to come, whatever their order in the feed', async () => {
  // Seen on 2026-12-30: one stopped reporting at 17, the other goes on.
  const [stuck, moving] = [update(17, 210), update(21, 349)];
  for (const both of [
    [stuck, moving],
    [moving, stuck],
  ]) {
    assert.deepEqual(word(both, 25), { delay: 349 }, 'the most advanced serves it first');
    assert.deepEqual(word(both, 21), { delay: 349 });
    assert.deepEqual(word(both, 19), { delay: 210 }, 'the first one has passed, not the second');
    assert.deepEqual(word(both, 16), { gone: true });
  }
  for (const both of [
    [update(5, 40), update(5, 90)],
    [update(5, 90), update(5, 40)],
    [update(5, undefined), update(5, 40)],
  ]) {
    assert.deepEqual(word(both, 8), { delay: 40 });
  }
  // Through the board: two entities, in both orders, and one of them canceled.
  const days = [await dayOf('20261223', [run('twice', 13 * 3600)])];
  const entity = (more, ...updates) => ({ tripId: 'twice', updates, ...more });
  const board = (trips) =>
    shown(boardFromFeed({ trips }, { days }, stop71, days[0].start + 12 * 3600));
  const [behind, ahead] = [entity({}, update(1, 600)), entity({}, update(3, 60))];
  assert.deepEqual(board([behind, ahead]), ['61']);
  assert.deepEqual(board([ahead, behind]), ['61']);
  const canceled = { ...behind, relationship: 3 };
  assert.deepEqual(board([canceled, ahead]), ['61']);
  assert.deepEqual(board([ahead, canceled]), ['61']);
  assert.deepEqual(board([canceled]), []);
  // Canceled, the most advanced one does not speak for the trip.
  assert.deepEqual(board([{ ...ahead, relationship: 3 }, behind]), ['70']);
  assert.deepEqual(board([ahead, entity({ startDate: '20261222' }, update(3, 0))]), ['61']);
});

test('a vehicle that stopped reporting does not hide the one that comes after it', async () => {
  // Scheduled at 13:00: one vehicle frozen at 8, on time; the other at 3, 15
  // minutes late. The stop is the 9th.
  const days = [await dayOf('20261223', [run('twice', 13 * 3600, { sequence: 9 })])];
  const board = (seconds, ...vehicles) =>
    shown(
      boardFromFeed(
        { trips: vehicles.map((updates) => ({ tripId: 'twice', updates })) },
        { days },
        stop71,
        days[0].start + 13 * 3600 + seconds,
      ),
    );
  const [frozen, moving] = [[update(8, 0)], [update(3, 900)]];
  for (const both of [
    [frozen, moving],
    [moving, frozen],
  ]) {
    assert.deepEqual(board(-60, ...both), ['1'], 'the most advanced, while it may come');
    assert.deepEqual(board(30, ...both), ['0']);
    assert.deepEqual(board(31, ...both), ['14'], 'its time is over: the next one');
    assert.deepEqual(board(900, ...both), ['0']);
    assert.deepEqual(board(931, ...both), [], 'both are over');
  }
  assert.deepEqual(board(31, frozen), [], 'nobody comes after it');
  // Without a delay to believe, it stands at the scheduled time: over as well.
  assert.deepEqual(board(31, [update(8, undefined)], moving), ['14']);
  // It does not call at this stop: nothing says that the other one does.
  assert.deepEqual(board(31, [update(9, 0, 1)], moving), []);
  // Two updates of one vehicle: the last one speaks, over or not.
  assert.deepEqual(board(31, [update(3, 900), update(8, 0)]), []);
});

test('a bus that waits along the line shows nowhere behind the one that runs the trip', async () => {
  // After route 811 on 2026-12-30. "first" runs the trip to its 13th stop; "relay"
  // waits for it there, on the trip from the start, given a place that jumps.
  const calls = [...Array(21).keys()].map((sequence) => ({
    stop: { 1: 'RKAP71', 9: 'POGL42', 16: 'RKAP72' }[sequence] ?? 'POGL01',
    sequence,
    time: START + sequence * 60,
  }));
  const codes = ['RKAP71', 'POGL42', 'RKAP72'];
  const days = [await dayOf('20261223', [{ id: '811', service: 'S', calls }], codes)];
  // Every bus is a minute late, one stop a minute.
  const driven = (minute) => [Math.max(0, minute - 1), Math.min(minute, 1) * 60];
  const relayAt = (minute) => {
    if (minute < 6) return [0, minute * 60];
    if (minute < 8) return [1, minute * 60];
    if (minute < 14) return [12, (minute - 11) * 60];
    return driven(minute);
  };
  const boards = async (minute, vehicles) => {
    const now = days[0].start + START + minute * 60;
    restoreFetch();
    stubFetch({
      [FEED]: encodeFeed({
        timestamp: now,
        entities: Object.entries(vehicles).map(([vehicleId, [stopSequence, delay]]) => ({
          tripUpdate: {
            trip: { tripId: '811' },
            vehicleId,
            stopTimeUpdates: [{ stopSequence, arrival: { delay } }],
          },
        })),
      }),
    });
    const feed = await getTripUpdates(config, { mono: minute * 60_000 });
    return codes.map((id) => shown(boardFromFeed(feed, { days }, { id, routes: [] }, now)));
  };
  const seen = [];
  for (let minute = 0; minute <= 20; minute += 1) {
    const first = minute < 14 ? { first: driven(minute) } : {};
    seen.push(await boards(minute, { relay: relayAt(minute), ...first }));
  }
  assert.deepEqual(seen[0], [['1'], ['9'], ['16']]);
  // From its third stop on: one bus, the right one, and none once it has passed.
  for (let minute = 3; minute <= 20; minute += 1) {
    const wait = (sequence) => (minute <= sequence + 1 ? [`${sequence + 1 - minute}`] : []);
    assert.deepEqual(seen[minute], [1, 9, 16].map(wait), `minute ${minute}`);
  }
  // The first one gone, the other still parked, late by the time since the start:
  // it is not at the first stop, and the stops served stay so.
  clearRealtimeCache();
  for (let minute = 0; minute < 14; minute += 1) {
    await boards(minute, { relay: relayAt(minute), first: driven(minute) });
  }
  for (const place of [0, 1, 12]) {
    assert.deepEqual(await boards(14, { relay: [place, 14 * 60] }), [[], [], ['16']]);
  }
  // A saved configuration forgets where they were.
  const again = (minute) => boards(minute, { relay: relayAt(minute), first: driven(minute) });
  clearRealtimeCache();
  for (let minute = 0; minute <= 3; minute += 1) await again(minute);
  assert.deepEqual((await again(4))[0], []);
  clearRealtimeCache();
  assert.deepEqual((await again(5))[0], ['1']);
});

test('a night bus of two service days stays one run when the feed changes copy', async () => {
  const start = serviceDayStart('20261224');
  const days = [
    await dayOf('20261223', [run('eve', 27 * 3600)]),
    await dayOf('20261224', [
      run('twin', 3 * 3600),
      run('pair1', 4 * 3600),
      run('pair2', 4 * 3600),
    ]),
  ];
  const known = new Map();
  const fired = [];
  const see = (minutesBefore, ...trips) => {
    const feed = trips.map((tripId) => ({ tripId, updates: [update(1, 0)] }));
    const board = boardFromFeed(
      { trips: feed },
      { days },
      stop71,
      start + (180 - minutesBefore) * 60,
    );
    fired.push(...departureCrossings(known, board).map((c) => `${c.tracking}:${c.threshold}`));
    return board;
  };
  see(11, 'eve');
  see(10, 'eve');
  // The other copy, further then closer again: the same bus.
  see(11, 'twin');
  see(10, 'twin');
  see(10, 'eve');
  see(9);
  assert.deepEqual(fired, ['live:10', 'all:10']);
  // Two vehicles at the same time on the same day are two runs.
  const runs = see(-10).map(({ runId }) => runId);
  assert.equal(runs.length, 2);
  assert.equal(new Set(runs).size, 2);
});

test('a night line of yesterday, after midnight, is on the board with its delay', async () => {
  // 02:00 on the 24th; the night service of the 23rd leaves at 26:10.
  const now = serviceDayStart('20261224') + 2 * 3600;
  const days = [
    await dayOf('20261223', [run('night', 26 * 3600 + 600)]),
    await dayOf('20261224', [run('day', 5 * 3600)]),
  ];
  const trips = [{ tripId: 'night', updates: [update(1, 120)] }];
  assert.deepEqual(minutesOf(boardFromFeed({ trips }, { days }, stop71, now)), [
    ['20261223_night', 12],
    ['20261224_day', 180],
  ]);
});

test('a night bus written on two service days is one departure', async () => {
  // 02:00 on the 24th: 27:00 of the 23rd is 3:00 of the 24th.
  const now = serviceDayStart('20261224') + 2 * 3600;
  const days = [
    await dayOf('20261223', [run('eve', 27 * 3600)]),
    // Two vehicles of the same day at the same time stay two.
    await dayOf('20261224', [
      // It left another stop at 1:50.
      {
        id: 'twin',
        service: 'S',
        calls: [{ stop: 'POGL01', sequence: 0, time: 2 * 3600 - 600 }, { time: 3 * 3600 }],
      },
      { ...run('other', 3 * 3600), route: '7' },
      run('pair1', 4 * 3600),
      run('pair2', 4 * 3600),
    ]),
  ];
  const board = (trips) =>
    boardFromFeed({ trips }, { days }, stop71, now)
      .map(({ tripId, minutes }) => [tripId.slice(9), minutes])
      .filter(([id]) => id === 'eve' || id === 'twin');
  const live = (tripId, ...updates) => ({ tripId, updates });
  assert.deepEqual(board([]), [['eve', 60]]);
  // The one the feed follows speaks, whichever day it is of.
  assert.deepEqual(board([live('eve', update(1, 120))]), [['eve', 62]]);
  assert.deepEqual(board([live('twin', update(1, 120))]), [['twin', 62]]);
  // Gone or canceled: its twin does not bring it back.
  assert.deepEqual(board([live('twin', update(9, 0))]), []);
  assert.deepEqual(board([{ ...live('twin'), relationship: 3 }]), []);
  const all = boardFromFeed({ trips: [] }, { days }, stop71, now);
  assert.deepEqual(
    all.map(({ tripId }) => tripId.slice(9)),
    ['eve', 'other', 'pair1', 'pair2'],
  );
});

test('the update of a trip_id that runs every day is for the run of its date', async () => {
  const day = 86_400;
  const now = serviceDayStart('20261223') + 12 * 3600;
  const trips = [run('daily', 13 * 3600)];
  const days = [
    await dayOf('20261223', trips),
    { ...(await dayOf('20261224', trips)), start: serviceDayStart('20261223') + day },
  ];
  const boardWith = (more) =>
    boardFromFeed(
      { trips: [{ tripId: 'daily', updates: [update(1, 300)], ...more }] },
      { days },
      stop71,
      now,
    ).map(({ minutes, realtime }) => [minutes, realtime]);
  assert.deepEqual(boardWith({}), [[65, true]]);
  assert.deepEqual(boardWith({ startDate: '20261223' }), [[65, true]]);
  assert.deepEqual(boardWith({ startDate: '20261222' }), [[60, false]]);
  // More than three hours ahead: not the run the feed speaks of.
  const early = boardFromFeed(
    { trips: [{ tripId: 'daily', updates: [update(1, 300)] }] },
    { days },
    stop71,
    now - 2.5 * 3600,
  );
  assert.deepEqual(early[0].realtime, false);
});

test('a trip that does not run that day is not on the board', async () => {
  const name = '20261223_20261224.zip';
  const zip = gtfsZip({
    calendar: [
      ['S', '20261223', '20261224'],
      ['OFF', '20261223', '20261224', '0000000'],
    ],
    trips: [run('runs', 13 * 3600), { ...run('stays', 13 * 3600), service: 'OFF' }],
  });
  const start = serviceDayStart('20261223');
  const days = [{ date: '20261223', start, tables: await readArchive(zip, name, ['RKAP71']) }];
  assert.deepEqual(minutesOf(boardFromFeed({ trips: [] }, { days }, stop71, start + 12 * 3600)), [
    ['20261223_runs', 60],
  ]);
});

test('the board looks 12 hours ahead, and 30 seconds back', async () => {
  const start = serviceDayStart('20261223');
  const days = [
    await dayOf('20261223', [
      run('gone', 6 * 3600 - 31),
      run('leaving', 6 * 3600 - 30),
      run('last', 18 * 3600),
      run('beyond', 18 * 3600 + 1),
    ]),
  ];
  const board = boardFromFeed({ trips: [] }, { days }, stop71, start + 6 * 3600);
  assert.deepEqual(minutesOf(board), [
    ['20261223_leaving', 0],
    ['20261223_last', 720],
  ]);
  // Its time is over, for the scenes: from the second after it.
  const goneAfter = (seconds) =>
    boardFromFeed({ trips: [] }, { days }, stop71, start + 18 * 3600 + seconds)[0].gone;
  assert.deepEqual([-1, 0, 1, 30].map(goneAfter), [false, false, true, true]);
});

// --- The clocks change --------------------------------------------------------

test('the days the clocks change, a time counts from noon minus 12 hours', async () => {
  // 28 March 2027: 24:00 of the 27th is midnight, 5:00 is 5:00 in summer time.
  for (const [date, five, night] of [
    ['20270328', Date.UTC(2027, 2, 28, 3), Date.UTC(2027, 2, 28, 23)],
    ['20271031', Date.UTC(2027, 9, 31, 4), Date.UTC(2027, 10, 1, 0)],
  ]) {
    const day = await dayOf(date, [run('five', 5 * 3600), run('night', 25 * 3600)]);
    for (const [id, instant] of [
      ['five', five],
      ['night', night],
    ]) {
      const board = boardFromFeed({ trips: [] }, { days: [day] }, stop71, instant / 1000 - 60);
      assert.deepEqual(minutesOf(board)[0], [`${date}_${id}`, 1], `${date} ${id}`);
    }
  }
});

// --- No departure, or no answer ------------------------------------------------

test('a night feed without a trip but a fresh header: "no departure", when the days are read', async (t) => {
  await ready(t);
  const [stop] = config.watched.stops;
  stubFetch(world(NOW_MS, []));
  assert.deepEqual(await fetchDepartures(config, stop, at()), []);
});

test('an empty board with tomorrow missing within the 12 hours is unknown', async (t) => {
  await useTimetable(t);
  // 20:00 on the 23rd; the only archive ends that day.
  const now = NOW_MS + 6 * 3_600_000;
  setTimetableClock({ now: () => now });
  const name = '20261222_20261223.zip';
  const trips = (time) => [run('evening', time)];
  const routes = (time) => ({
    [FEED]: tripFeed([], now / 1000),
    [LIST]: listPage([{ name }]),
    [ARCHIVE]: archiveAnswer(
      name,
      gtfsZip({ calendar: [['S', '20261222', '20261223']], trips: trips(time) }),
    ),
  });
  const [stop] = config.watched.stops;
  stubFetch(routes(19 * 3600));
  await assert.rejects(fetchDepartures(config, stop, { now, mono: 0 }), (err) => {
    assert.ok(err instanceof RealtimeApiError);
    assert.deepEqual(err.userMessage, MISSING_MESSAGE);
    return true;
  });
  // In the morning the same missing day is out of sight: nothing left to say.
  const morning = serviceDayStart('20261223') * 1000 + 11 * 3_600_000;
  clearRealtimeCache();
  restoreFetch();
  stubFetch({ [FEED]: tripFeed([], morning / 1000) });
  assert.equal(localDay(morning).hour, 11);
  assert.equal((await fetchDepartures(config, stop, { now: morning, mono: 0 })).length, 1);
  // A stop without any departure left: "none", not "unknown".
  const bus = config.watched.stops[2];
  assert.deepEqual(await fetchDepartures(config, bus, { now: morning, mono: 0 }), []);
});

test('a feed without a header time is refused, never shown as real time', async (t) => {
  await ready(t);
  stubFetch({ ...sources(), [FEED]: encodeFeed({ timestamp: 0 }) });
  await assert.rejects(
    fetchDepartures(config, config.watched.stops[0], at()),
    (err) => err instanceof RealtimeApiError && /ne porte pas de date/.test(err.userMessage.fr),
  );
});

// --- The shared cache ----------------------------------------------------------

test('one read of the open feed serves every stop', async (t) => {
  await ready(t);
  const calls = stubFetch(sources());
  for (const stop of config.watched.stops) await fetchDepartures(config, stop, at());
  await fetchDepartures(config, config.watched.stops[0], at(30_000));
  assert.equal(feedReads(calls), 1);
  const call = calls.find(({ url }) => url.includes(FEED));
  assert.equal(call.url, NETWORK.realtime.tripUpdatesUrl);
  assert.match(call.headers['User-Agent'], /^gladys-poznan-transit\//);
  // The protobuf type first, */* kept (some servers answer 406 to a strict one).
  assert.match(call.headers.Accept, /^application\/x-protobuf,.*\*\/\*/);
  // A new interval reads again.
  await fetchDepartures(config, config.watched.stops[0], at(60_000));
  assert.equal(feedReads(calls), 2);
  // The list and the archive were read once.
  assert.equal(calls.length, 4);
});

test('a stop the configuration does not list (a suggestion) is read too', async (t) => {
  await ready(t);
  const calls = stubFetch(sources());
  const archiveReads = [];
  setTimetableReader((file, ...rest) => {
    if (/gtfs-/.test(file)) archiveReads.push(file);
    return readFile(file, ...rest);
  });
  const typedNothing = normalizeConfig();
  const suggested = { id: 'RKAP71', routes: [], name: null };
  setPolledStops([suggested, { id: 'POGL42', routes: [], name: null }]);
  assert.equal((await fetchDepartures(typedNothing, suggested, at())).length, 2);
  // The other polled stop was read with it: nothing to extract again.
  assert.equal((await fetchDepartures(typedNothing, { id: 'POGL42', routes: [] }, at())).length, 1);
  assert.equal(calls.length, 3);
  assert.deepEqual(archiveReads, []);
});

test('a feed served cut short or empty: the last good read stands in a while', async (t) => {
  await ready(t);
  const whole = tripFeed([{ trip: 'soon', delay: 60, sequence: 1 }], NOW);
  let served = whole;
  stubFetch({ ...sources(), [FEED]: () => served });
  const [stop] = config.watched.stops;
  const delays = async (mono) =>
    (await fetchDepartures(config, stop, at(mono))).map(({ delaySeconds }) => delaySeconds);
  assert.deepEqual(await delays(0), [60, undefined]);

  // The server gives the file cut short, then empty, while rewriting it.
  served = { status: 200, body: whole.subarray(0, whole.length - 5) };
  assert.deepEqual(await delays(60_000), [60, undefined]);
  served = new Uint8Array(0);
  assert.deepEqual(await delays(STALE_FEED_MAX_MS - 1000), [60, undefined]);
  // Too old to stand in: the failure shows.
  await assert.rejects(delays(STALE_FEED_MAX_MS), GtfsRealtimeDecodeError);
  // Without a good read before, it shows at once.
  clearRealtimeCache();
  await assert.rejects(delays(0), GtfsRealtimeDecodeError);
});

// --- Refusals -----------------------------------------------------------------

test('an open feed failing is not about a key', async (t) => {
  await ready(t);
  stubFetch({ ...sources(), [FEED]: { status: 403, body: 'Forbidden: key' } });
  await assert.rejects(fetchDepartures(config, config.watched.stops[0], at()), (err) => {
    assert.equal(err.status, 403);
    assert.equal(err.userMessage, undefined);
    return true;
  });
  assert.equal(realtimeErrorFor(503, 'Service Unavailable', 'x').userMessage, undefined);
});

test('a network error is reported, and a key would be redacted', async () => {
  globalThis.fetch = async (url, options) => {
    throw new Error(`connect ECONNREFUSED ${url} ${JSON.stringify(options.headers)}`);
  };
  await assert.rejects(
    getTripUpdates(config, { mono: 0 }),
    (err) => err instanceof RealtimeApiError && /unreachable/.test(err.message),
  );
  assert.equal(redact('a k3y b k3y', 'k3y'), 'a *** b ***');
  assert.equal(redact('text', ''), 'text');
});

test('a wall clock set back an hour neither keeps the feed fresh nor reads it early', async (t) => {
  await ready(t);
  const calls = stubFetch(sources());
  const stop = config.watched.stops[0];
  await fetchDepartures(config, stop, { now: NOW_MS, mono: 1_000 });
  // An hour back on the wall clock, a minute later on the monotonic one: read.
  await fetchDepartures(config, stop, { now: NOW_MS - 3_600_000, mono: 61_000 });
  assert.equal(feedReads(calls), 2);
  // 5 min forward on the wall clock (ten would make the feed look dead),
  // 10 s later: not read again.
  await fetchDepartures(config, stop, { now: NOW_MS + 300_000, mono: 71_000 });
  assert.equal(feedReads(calls), 2);
});

test('the feed is never read again under 26 s, the minimum interval included', async () => {
  // A 20 s interval asked for is raised to the 30 s floor of the open data.
  const fast = normalizeConfig({ stops: 'RKAP71', departures_poll_frequency: 20 });
  assert.equal(fast.departures_poll_frequency, 30);
  const calls = stubFetch(sources());
  await getTripUpdates(fast, { mono: 0 });
  await getTripUpdates(fast, { mono: 25_900 });
  assert.equal(calls.length, 1);
  assert.equal(FEED_REBUILD_MS, 30_000);
  // Under the 27 s the poll schedule lets a 30 s device through again.
  await getTripUpdates(fast, { mono: 26_000 });
  assert.equal(calls.length, 2);
});

// --- Cadence -------------------------------------------

/**
 * Ticks of a device on a controlled monotonic clock, as pollDevice runs them:
 * the schedule decides, and a due stop reads the departures (a few ms later).
 * Returns the instants of the network reads.
 */
async function readsOnTicks(ticks, intervalMs, read) {
  clearPollSchedule();
  const reads = [];
  for (const at of ticks) {
    if (!dueForRead('transit-stop:RKAP71', intervalMs, at)) continue;
    const before = reads.length;
    if (await read(at + 5)) reads.push(at);
    assert.ok(reads.length - before <= 1);
  }
  clearPollSchedule();
  return reads;
}

test('a 60 s refresh reads the feed every 60 s, never 120 s (tick jitter, second trigger)', async () => {
  const calls = stubFetch(sources());
  const read = async (mono) => {
    const before = calls.length;
    await getTripUpdates(config, { mono });
    return calls.length > before;
  };
  const gaps = (reads) => reads.slice(1).map((at, i) => at - reads[i]);
  // The internal loop alone: the first read at start, then ticks that drift a
  // few ms under the minute (59.97 s).
  const loop = Array.from({ length: 10 }, (_, k) => k * 59_970);
  const alone = await readsOnTicks(loop, 60_000, read);
  assert.equal(alone.length, 10, `reads at ${alone}`);
  assert.ok(
    gaps(alone).every((gap) => gap < 61_000),
    `gaps ${gaps(alone)}`,
  );
  // With the core ticking too, 30 s or 57 s after the loop.
  for (const shift of [30_000, 57_000]) {
    clearRealtimeCache();
    const both = [...loop, ...loop.map((at) => at + shift)].sort((a, b) => a - b);
    const reads = await readsOnTicks(both, 60_000, read);
    assert.ok(
      gaps(reads).every((gap) => gap >= 54_000 && gap < 61_000),
      `${shift}: ${gaps(reads)}`,
    );
    assert.ok(reads.length >= 9, `${shift}: ${reads.length} reads`);
  }
});

test('a 5-minute source ticked twice a minute is read every 300 s, not 270 s', async () => {
  assert.equal(readFloorMs(60_000), 55_000);
  assert.equal(readFloorMs(300_000), 295_000);
  assert.equal(readFloorMs(200), 180);
  const loop = Array.from({ length: 11 }, (_, k) => k * 60_000);
  const both = [...loop, ...loop.map((at) => at + 30_000)].sort((a, b) => a - b);
  const reads = await readsOnTicks(both, 300_000, async () => true);
  assert.deepEqual(reads, [0, 300_000, 600_000]);
});

// --- Stale feed and JSON answer ------------------------

test('a TripUpdates feed stopped for over 10 min fails with a message, never a stale board', async (t) => {
  await ready(t);
  const stop = config.watched.stops[0];
  stubFetch(sources({ timestamp: NOW - DEAD_FEED_SECONDS - 60 }));
  await assert.rejects(fetchDepartures(config, stop, at()), (err) => {
    assert.ok(err instanceof RealtimeApiError);
    assert.match(err.userMessage.en, /not been updated for 11 min/);
    assert.match(err.userMessage.fr, /11 min/);
    return true;
  });
  clearRealtimeCache();
  restoreFetch();
  stubFetch(sources({ timestamp: NOW - DEAD_FEED_SECONDS }));
  assert.equal((await fetchDepartures(config, stop, at())).length, 2);
});

test('a JSON answer of the gateway is told as such, never decoded', async () => {
  const body = Buffer.from(tripFeed([])).toString('base64');
  stubFetch({ [FEED]: { status: 200, body, headers: { 'Content-Type': 'application/json' } } });
  await assert.rejects(getTripUpdates(config), (err) => {
    assert.ok(err instanceof RealtimeApiError);
    assert.match(err.userMessage.en, /JSON instead of GTFS-Realtime/);
    return true;
  });
});

// --- Devices added within an interval -------------------------

test('devices added one after the other, or at once, cost one read of the feed', async (t) => {
  await ready(t);
  const calls = stubFetch(sources());
  const [first, , other] = config.watched.stops;
  const alone = normalizeConfig({ stops: 'RKAP71' });
  assert.equal((await fetchDepartures(alone, first, at())).length, 2);
  // Another stop 300 ms later: its archive read again, from /data.
  assert.equal((await fetchDepartures(config, other, at(300))).length, 1);
  assert.equal(calls.length, 3);
  // Three asked together: one read.
  clearRealtimeCache();
  await Promise.all(config.watched.stops.map((stop) => fetchDepartures(config, stop, at())));
  assert.equal(calls.length, 4);
});

// --- Review r2: M-b, M-c, M-d --------------------------------------------------

test('a failed read is tried again after a minute, never at the full interval', () => {
  for (const intervalMs of [60_000, 300_000]) {
    clearPollSchedule();
    assert.equal(dueForRead('k', intervalMs, 0), true);
    readFailed('k', intervalMs, 0);
    assert.equal(dueForRead('k', intervalMs, 54_999), false, `${intervalMs}: too soon`);
    assert.equal(dueForRead('k', intervalMs, 55_000), true, `${intervalMs}: a minute later`);
  }
  clearPollSchedule();
});

test('the cached feed is not served to another API key', async () => {
  const calls = stubFetch(sources());
  await getTripUpdates({ ...config, api_key: 'one' }, { mono: 0 });
  await getTripUpdates({ ...config, api_key: 'one' }, { mono: 1000 });
  assert.equal(calls.length, 1);
  await getTripUpdates({ ...config, api_key: 'two' }, { mono: 2000 });
  assert.equal(calls.length, 2);
  // Nor does it stand in for a broken feed read under another key.
  restoreFetch();
  stubFetch({ [FEED]: new Uint8Array(0) });
  await assert.rejects(
    getTripUpdates({ ...config, api_key: 'three' }, { mono: 90_000 }),
    GtfsRealtimeDecodeError,
  );
});

test('M2: a feed taken off the server says so, and is asked again ever later', async (t) => {
  t.after(() => clearPauses());
  const calls = stubFetch({ [FEED]: { status: 404, body: '<html>404</html>' } });
  await assert.rejects(getTripUpdates(config), (err) => {
    assert.ok(err instanceof RealtimeApiError);
    assert.match(
      err.userMessage.en,
      /GTFS TripUpdates feed is not published any more \(HTTP 404\)/,
    );
    assert.match(err.userMessage.fr, /n’est plus publié \(HTTP 404\)/);
    return true;
  });
  // Paused like after a 5xx: no request, the same cause, and when to try.
  const url = NETWORK.realtime.tripUpdatesUrl;
  assert.ok(pausedFor(url) > PAUSE_MIN_MS * 0.9);
  await assert.rejects(getTripUpdates(config), (err) => {
    assert.match(err.userMessage.en, /not published any more \(HTTP 404\).* Next try in \d+ min\./);
    return true;
  });
  assert.equal(calls.length, 1);
  // A 410 too; a 404 of a source that does not ask for it (a directory) never
  // pauses.
  clearPauses();
  restoreFetch();
  stubFetch({ [FEED]: { status: 410, body: '' }, '/elsewhere': { status: 404, body: '' } });
  await assert.rejects(getTripUpdates(config), /feed gone/);
  assert.ok(pausedFor(url) > 0);
  const other = new URL('/elsewhere', url).href;
  assert.equal((await request(other)).status, 404);
  assert.equal(pausedFor(other), 0);
});

test('M2: a feed that is not GTFS-Realtime (HTML, cut) says so in the status line', async () => {
  for (const body of ['<html><body>Przerwa techniczna</body></html>', new Uint8Array(0)]) {
    clearRealtimeCache();
    restoreFetch();
    stubFetch({ [FEED]: { status: 200, body } });
    await assert.rejects(getTripUpdates(config), (err) => {
      assert.ok(err instanceof GtfsRealtimeDecodeError);
      assert.match(err.userMessage.en, /not a real-time feed/);
      assert.match(err.userMessage.fr, /autre chose qu’un flux temps réel/);
      return true;
    });
  }
});
