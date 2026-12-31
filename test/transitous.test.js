// -----------------------------------------------------------------------------
// Transitous client: departures of a stop code, route labels, descriptions.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearTransitousCache,
  describeStop,
  formatRoutes,
  gtfsId,
  scheduledDepartures,
  stopTimes,
  tidyHeadsign,
  TransitousError,
} from '../src/api/transitous.js';
import { distanceMeters, stopByCode } from '../src/api/stops.js';
import { stopTimesPayload } from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';

const HOME = { lat: 52.408, lon: 16.9125 };
const NOW = Date.UTC(2026, 9, 11, 16, 0, 0);

beforeEach(() => clearTransitousCache());
afterEach(() => restoreFetch());

test('Transitous ids give back the GTFS ids', () => {
  assert.equal(gtfsId('pl-Poznań_3282'), '3282');
  assert.equal(gtfsId('20261224_04:31_pl-Poznań_1_5756094^Y+'), '1_5756094^Y+');
  assert.equal(gtfsId(undefined), '');
});

test('a stop code is asked by its GTFS id, with a User-Agent', async () => {
  const calls = stubFetch({ '/v5/stoptimes': stopTimesPayload(NOW, [{ minutes: 3 }]) });
  await stopTimes('RKAP71');
  assert.match(calls[0].url, /stopId=pl-Pozna%C5%84_1769&n=10/);
  assert.match(calls[0].headers['User-Agent'], /^gladys-poznan-transit\/.*github\.com/);
  assert.equal(calls.length, 1);
  await assert.rejects(stopTimes('00000'), TransitousError);
});

test('a pole numbered anew: the id Transitous does not know costs nothing', async () => {
  // REMO01 is 1632 until the end of 2026, then 4694.
  const gone = { status: 404, body: '{"error":"stop_found=false"}' };
  const answer = (known) => (url) =>
    url.includes(`_${known}&`) ? stopTimesPayload(NOW, [{ minutes: 3, stopId: known }]) : gone;
  for (const known of ['1632', '4694']) {
    restoreFetch();
    stubFetch({ '/v5/stoptimes': answer(known) });
    assert.equal((await stopTimes('REMO01')).length, 1, known);
  }
  restoreFetch();
  stubFetch({ '/v5/stoptimes': gone });
  await assert.rejects(stopTimes('REMO01'), TransitousError);
});

test('the departures: route labels from the table, other poles and termini dropped', async () => {
  stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [
      { minutes: 3 },
      {
        minutes: 7,
        routeId: '171',
        shortName: '171',
        headsign: 'Os. Sobieskiego',
        delayMinutes: 2,
      },
      // Transitous answers for a group of stops: the other side of the street
      // is another pole.
      { minutes: 8, stopId: '1770' },
      { minutes: 9, cancelled: true },
      { minutes: 10, pickupType: 'NOT_ALLOWED' },
      // A route the table does not know: the short name, without its zeros.
      {
        minutes: 11,
        routeId: 'new line',
        shortName: '0R5',
        headsign: 'Dębiec',
        realTime: true,
      },
    ]),
  });
  const departures = await stopTimes('RKAP71');
  assert.deepEqual(
    departures.map(({ route, headsign, delaySeconds, realtime }) => [
      route,
      headsign,
      delaySeconds,
      realtime,
    ]),
    [
      ['5', 'Górczyn', 0, false],
      ['171', 'Os. Sobieskiego', 120, false],
      ['R5', 'Dębiec', 0, true],
    ],
  );
});

test('headsigns lose the route they repeat', () => {
  assert.equal(tidyHeadsign('5 Górczyn', '5'), 'Górczyn');
  assert.equal(tidyHeadsign('Górczyn', '5'), 'Górczyn');
  assert.equal(tidyHeadsign('5', '5'), '5');
  // A headsign that only starts with the same digits is kept.
  assert.equal(tidyHeadsign('51 Pułku', '5'), '51 Pułku');
  assert.equal(tidyHeadsign('W Mall', ''), 'W Mall');
  assert.equal(tidyHeadsign('', '10'), '');
  // Poznań leaves a "/" at the end of some.
  assert.equal(tidyHeadsign('Żabinko/', '690'), 'Żabinko');
  assert.equal(tidyHeadsign('Rogalin / Świątniki / ', '690'), 'Rogalin / Świątniki');
});

test('scheduled departures have the shape of the real-time board', async () => {
  stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [
      { minutes: -5 },
      { minutes: 4, routeId: '171', shortName: '171', headsign: 'Os. Sobieskiego' },
      { minutes: 2 },
    ]),
  });
  const board = await scheduledDepartures({ id: 'RKAP71', routes: [] }, { now: NOW });
  assert.deepEqual(
    board.map(({ route, minutes, realtime, headsign }) => [route, minutes, realtime, headsign]),
    [
      ['5', 2, false, 'Górczyn'],
      ['171', 4, false, 'Os. Sobieskiego'],
    ],
  );
  const filtered = await scheduledDepartures({ id: 'RKAP71', routes: ['171'] }, { now: NOW });
  assert.deepEqual(
    filtered.map((departure) => departure.route),
    ['171'],
  );
});

test('a stop description is cached for a day, and survives a failed refresh', async () => {
  const calls = stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [
      { minutes: 1, routeId: '171', shortName: '171', headsign: 'Os. Sobieskiego' },
      { minutes: 2 },
      { minutes: 3 },
    ]),
  });
  const description = await describeStop('RKAP71', { mono: 1000 });
  assert.equal(formatRoutes(description), '5 → Górczyn, 171 → Os. Sobieskiego');
  assert.equal(description.name, 'Rondo Kaponiera');
  await describeStop('RKAP71', { mono: 1000 + 3_600_000 });
  assert.equal(calls.length, 1);

  restoreFetch();
  stubFetch({ '/v5/stoptimes': { status: 503, body: 'down' } });
  const stale = await describeStop('RKAP71', { mono: 1000 + 2 * 86_400_000 });
  assert.equal(stale, description);
  assert.equal(await describeStop('00000', { mono: 1000 }), null);
});

test('a route serving both directions lists both', async () => {
  stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [
      { minutes: 1, headsign: 'West' },
      { minutes: 2, headsign: 'East' },
      { minutes: 3, headsign: 'West' },
    ]),
  });
  assert.equal(formatRoutes(await describeStop('RKAP71', { mono: 1000 })), '5 → West/East');
});

test('distances', () => {
  assert.equal(distanceMeters(HOME, HOME), 0);
  const oneKmNorth = { lat: HOME.lat + 1 / 111.2, lon: HOME.lon };
  assert.ok(Math.abs(distanceMeters(HOME, oneKmNorth) - 1000) < 5);
});

test('a hostile headsign is cut and read in linear time', () => {
  const hostile = `a${' '.repeat(80_000)}b`;
  const started = performance.now();
  const value = tidyHeadsign(hostile, '10');
  assert.ok(performance.now() - started < 300, 'quadratic regex');
  assert.ok(value.length <= 200);
  assert.ok(tidyHeadsign(`x${' /'.repeat(40_000)}`, '').length <= 200);
});

test('the stop description ages on the monotonic clock, never on the wall clock', async (t) => {
  const calls = stubFetch({ '/v5/stoptimes': stopTimesPayload(NOW, [{ minutes: 1 }]) });
  await describeStop('RKAP71', { mono: 5_000_000 });
  // A wall clock jumping a day ahead ages nothing.
  t.mock.method(Date, 'now', () => NOW + 86_400_000 * 3);
  await describeStop('RKAP71', { mono: 5_000_000 + 1000 });
  assert.equal(calls.length, 1);
  // A time before the recorded one is stale, never fresh.
  await describeStop('RKAP71', { mono: 4_000_000 });
  assert.equal(calls.length, 2);
  await describeStop('RKAP71', { mono: 4_000_000 + 2000 });
  assert.equal(calls.length, 2);
});

/**
 * Transitous at a crossing: it answers for the stops around too, soonest first and
 * `n` at most, unless asked for this stop only (as measured on 2026-12-31).
 */
const crossing = (own) => (href) => {
  const query = new URL(href).searchParams;
  const alone = query.get('radius') === '1' && query.get('exactRadius') === 'true';
  const busy = Array.from({ length: 30 }, (_, i) => ({ minutes: 1 + 3 * i, stopId: 'busy' }));
  const listed = [...own, ...(alone ? [] : busy)].sort((a, b) => a.minutes - b.minutes);
  return stopTimesPayload(NOW, listed.slice(0, Number(query.get('n'))));
};

test('a quiet stop next to a busy one shows its own departures, in one request', async () => {
  // Budziszyńska, next to a busy stop.
  const own = [{ minutes: 125, stopId: stopByCode('BUDZ01').query[0] }];
  const calls = stubFetch({ '/v5/stoptimes': crossing(own) });
  assert.equal((await stopTimes('BUDZ01')).length, 1);
  assert.equal(calls.length, 1);
  assert.notEqual(formatRoutes(await describeStop('BUDZ01')), '');
});

test('a station is asked with its platforms, a code of several poles pole by pole', async () => {
  const stop = stopByCode('BUDZ01');
  const { ids, query } = stop;
  const calls = stubFetch({ '/v5/stoptimes': crossing([]) });
  const alone = () =>
    calls.splice(0).map(({ url }) => new URL(url).searchParams.get('exactRadius') === 'true');
  try {
    stop.ids = [...query, 'platform'];
    await stopTimes('BUDZ01');
    assert.deepEqual(alone(), [false]);
    stop.query = [...query, 'platform'];
    await stopTimes('BUDZ01');
    assert.deepEqual(alone(), [true, true]);
  } finally {
    Object.assign(stop, { ids, query });
  }
});
