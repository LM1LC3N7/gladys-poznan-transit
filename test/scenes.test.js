// -----------------------------------------------------------------------------
// Scene triggers (computed from one poll to the next) and scene actions.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { GladysApiError, GladysIntegration } from '@gladysassistant/integration-sdk';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { useTimetable, world } from './helpers/fixtures.js';
import { normalizeConfig } from '../src/config.js';
import { pollDevice } from '../src/devices/index.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';
import { clearStateCache } from '../src/devices/stateCache.js';
import { clearReadings } from '../src/devices/readings.js';
import { createStopBlueprint } from '../src/devices/stop.js';
import {
  clearSceneMemory,
  departureCrossings,
  FORGET_RUN_MS,
  forgetSceneReading,
  publishSceneEvents,
  SCENE_TRIGGERS,
} from '../src/scenes/triggers.js';
import { SCENE_ACTIONS } from '../src/scenes/actions.js';
import { clearRealtimeCache } from '../src/api/realtime.js';

const config = normalizeConfig({ stops: 'RKAP71', language: 'fr' });

beforeEach(() => {
  clearPollSchedule();
  clearStateCache();
  clearReadings();
  clearSceneMemory();
  clearRealtimeCache();
});
afterEach(() => restoreFetch());

const blueprint = createStopBlueprint({ id: 'RKAP71', routes: [], name: null });
const tram = (id, minutes, realtime = true, route = '5') => ({
  tripId: id,
  runId: id,
  route,
  minutes,
  realtime,
});
const sent = (gladys) => gladys.sceneEvents.map(({ data }) => `${data.tracking}:${data.threshold}`);

/** Follow the reads of a stop: the events of each, as "live:5". */
function follower() {
  const gladys = createFakeGladys();
  return async (...departures) => {
    const before = gladys.sceneEvents.length;
    await publishSceneEvents(gladys, blueprint, 'Stop', departures, 'fr');
    return sent(gladys).slice(before);
  };
}
/** The events of one run read after read: minutes, or "~minutes" when not tracked. */
async function eventsOf(...reads) {
  clearSceneMemory();
  const read = follower();
  const events = [];
  for (const wait of reads) {
    const minutes = Number(String(wait).replace('~', ''));
    events.push(await read(tram('A', minutes, !String(wait).startsWith('~'))));
  }
  return events;
}

test('a vehicle is followed by its run: every mark it crosses fires, once per kind of scene', async () => {
  const read = follower();
  assert.deepEqual(await read(tram('A', 11)), []);
  assert.deepEqual(await read(tram('A', 4)), ['live:5', 'all:5', 'live:10', 'all:10']);
  // The next one taking the place of the one that left is not a crossing.
  assert.deepEqual(await read(tram('B', 9)), []);
  // One appearing on the board did not approach.
  assert.deepEqual(await read(tram('B', 9), tram('C', 2)), []);
  assert.deepEqual(await read(tram('C', 1)), ['live:1', 'all:1']);
  // Without an identity, a run cannot be followed.
  assert.deepEqual(await read(tram(undefined, 11)), []);
  assert.deepEqual(await read(tram(undefined, 4)), []);
});

test('a canceled run counts down to 0: only the scenes that ask for "~" start', async () => {
  assert.deepEqual(await eventsOf('~16', '~14', '~9', '~4', '~0'), [
    [],
    ['all:15'],
    ['all:10'],
    ['all:5'],
    ['all:1', 'all:2', 'all:3'],
  ]);
});

test('a delay that swings fires each mark once per run', async () => {
  const events = await eventsOf(16, 15, 16, 14, 25, 15, 6, 5, 6, 5);
  assert.deepEqual(events.flat(), ['live:15', 'all:15', 'live:10', 'all:10', 'live:5', 'all:5']);
});

test('a scheduled run that becomes tracked, late: one event per mark and kind of scene', async () => {
  assert.deepEqual(await eventsOf('~11', '~9', 15, 11, 10, 9), [
    [],
    ['all:10'],
    [],
    [],
    // The scenes that count both had theirs with the scheduled time.
    ['live:10'],
    [],
  ]);
});

test('a run already under a mark when it becomes tracked fires it then', async () => {
  assert.deepEqual(await eventsOf('~6', '~4', 4, 3), [
    [],
    ['all:5'],
    ['live:5'],
    ['live:3', 'all:3'],
  ]);
  // Never seen above the mark, it appeared: tracked or not.
  assert.deepEqual(await eventsOf('~4', 4), [[], []]);
});

test('a run whose tracking stops fires nothing on its scheduled time', async () => {
  assert.deepEqual(await eventsOf(40, '~4', 39, 15), [[], [], [], ['live:15', 'all:15']]);
});

test('a run not listed for three hours is forgotten, not before', () => {
  const known = new Map();
  departureCrossings(known, [tram('A', 16), tram('C', 200)], 0);
  departureCrossings(known, [tram('B', 16), tram('C', 20)], FORGET_RUN_MS);
  assert.deepEqual([...known.keys()], ['A', 'C', 'B']);
  departureCrossings(known, [], FORGET_RUN_MS + 1);
  assert.deepEqual([...known.keys()], ['C', 'B']);
});

const failed = (cause) => new TypeError('fetch failed', { cause });
const coded = (code, syscall) => Object.assign(new Error(code), { code, syscall });
/** What `publishSceneEvent` throws when Gladys may have the event. */
const LOST = {
  timeout: new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
  cut: failed(coded('ECONNRESET', 'read')),
  closed: failed(coded('UND_ERR_SOCKET')),
  terminated: new TypeError('terminated', { cause: coded('UND_ERR_SOCKET') }),
};
/** What it throws when Gladys does not have it. */
const NOT_TAKEN = {
  refused: new GladysApiError(503, 'SERVER_ERROR', 'busy'),
  limited: new GladysApiError(429, 'TOO_MANY_REQUESTS', 'busy'),
  unreached: failed(coded('ECONNREFUSED', 'connect')),
  unrouted: failed(coded('EHOSTUNREACH', 'connect')),
  unnamed: failed(coded('ENOTFOUND', 'getaddrinfo')),
  unresolved: failed(coded('EAI_AGAIN', 'getaddrinfo')),
  silent: failed(coded('UND_ERR_CONNECT_TIMEOUT')),
  addresses: failed(new AggregateError([coded('ETIMEDOUT', 'connect')])),
  names: failed(Object.assign(new AggregateError([]), { code: 'ECONNREFUSED' })),
};

const ANSWERS = { ...LOST, ...NOT_TAKEN };

/**
 * A stop read again and again: `read(minutes, answer)` gives the marks that left
 * for Gladys, taken or not, for the scenes of the tracked vehicles. `only`: the
 * mark that gets this answer, the others are taken.
 */
function attempts() {
  clearSceneMemory();
  const gladys = createFakeGladys();
  return async (minutes, answer = null, { only, ...more } = {}) => {
    const left = [];
    gladys.publishSceneEvent = async (key, data) => {
      const threshold = Number(data.threshold);
      if (data.tracking === 'live') left.push(threshold);
      if (answer && (only ?? threshold) === threshold) throw ANSWERS[answer];
    };
    const board = minutes === null ? [] : [{ ...tram('A', minutes), ...more }];
    await publishSceneEvents(gladys, blueprint, 'Stop', board, 'fr');
    return left;
  };
}

test('an event whose answer is lost counts as sent: never the same scene twice', async () => {
  for (const lost of Object.keys(LOST)) {
    const read = attempts();
    await read(12);
    assert.deepEqual(await read(5, lost), [5, 10], lost);
    assert.deepEqual(await read(4, lost), [], lost);
    assert.deepEqual(await read(3, lost), [3], lost);
    assert.deepEqual(await read(2), [2], lost);
    assert.deepEqual(await read(1), [1], lost);
  }
});

test('an event Gladys did not take is tried once more, the lowest mark only', async () => {
  for (const refusal of Object.keys(NOT_TAKEN)) {
    let read = attempts();
    await read(12);
    assert.deepEqual(await read(5, refusal), [5, 10], refusal);
    assert.deepEqual(await read(4), [5], `${refusal}: "10" is not said any more`);
    assert.deepEqual(await read(4), [], `${refusal}: taken`);
    // Refused again: not a third time.
    read = attempts();
    await read(12);
    await read(5, refusal);
    assert.deepEqual(await read(4, refusal), [5], refusal);
    assert.deepEqual(await read(4), [], `${refusal}: not a third time`);
  }
});

test('a refused mark is dropped for a lower one, or when it is not true any more', async () => {
  let read = attempts();
  await read(12);
  assert.deepEqual(await read(9, 'refused'), [10]);
  assert.deepEqual(await read(0), [1, 2, 3, 5], 'without "10"');
  assert.deepEqual(await read(0), []);
  // Crossed together, the lower one was taken: the higher one is over.
  read = attempts();
  await read(12);
  assert.deepEqual(await read(4, 'refused', { only: 10 }), [5, 10]);
  assert.deepEqual(await read(4), []);
  // The delay grew: not true at the next read, not tried later either.
  read = attempts();
  await read(12);
  await read(9, 'refused');
  assert.deepEqual(await read(11), []);
  assert.deepEqual(await read(9), []);
});

test('no late event for a vehicle that left, nor after a read without it', async () => {
  const refusedAtOne = async () => {
    const read = attempts();
    await read(2);
    assert.deepEqual(await read(1, 'refused'), [1]);
    return read;
  };
  let read = await refusedAtOne();
  assert.deepEqual(await read(0, null, { gone: false }), [1]);
  read = await refusedAtOne();
  assert.deepEqual(await read(0, null, { gone: true }), []);
  assert.deepEqual(await read(0), []);
  read = await refusedAtOne();
  assert.deepEqual(await read(null), []);
  assert.deepEqual(await read(0), []);
  read = await refusedAtOne();
  forgetSceneReading(blueprint.key);
  assert.deepEqual(await read(0), []);
});

test('a vehicle that has left crosses no mark any more, unless it is still to come', async () => {
  // Seen on 2026-12-30: 6 minutes away, then gone at the next read.
  let read = attempts();
  await read(6);
  assert.deepEqual(await read(0, null, { gone: true }), []);
  // Its delay grew: it did not leave.
  assert.deepEqual(await read(4), [5]);
  read = attempts();
  await read(6);
  assert.deepEqual(await read(0, null, { gone: false }), [1, 2, 3, 5]);
});

test('each kind of scene has its own second try', async () => {
  const gladys = createFakeGladys();
  const accept = gladys.publishSceneEvent;
  const read = async (minutes, refusedKind) => {
    const before = gladys.sceneEvents.length;
    gladys.publishSceneEvent = async (key, data) => {
      if (data.tracking === refusedKind) throw ANSWERS.refused;
      await accept.call(gladys, key, data);
    };
    await publishSceneEvents(gladys, blueprint, 'Stop', [tram('A', minutes)], 'fr');
    return sent(gladys).slice(before);
  };
  await read(6);
  assert.deepEqual(await read(5, 'all'), ['live:5']);
  assert.deepEqual(await read(4), ['all:5']);
  assert.deepEqual(await read(3, 'live'), ['all:3']);
  assert.deepEqual(await read(3), ['live:3']);
});

test('the errors of the SDK itself: refusal, answer lost, connection never made', async (t) => {
  let answer;
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => answer(request, response));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve) => server.close(resolve));
  t.after(() => {
    server.closeAllConnections();
    return server.listening ? close() : undefined;
  });
  const hostApiUrl = `http://127.0.0.1:${server.address().port}`;
  /** The tries of a read above "5", of the one that crosses it, of the next. */
  const threeReads = async (requestTimeout) => {
    clearSceneMemory();
    const client = new GladysIntegration({ hostApiUrl, token: 't', selector: 's', requestTimeout });
    const gladys = createFakeGladys();
    const counts = [];
    let tries = 0;
    gladys.publishSceneEvent = (key, data) => {
      if (data.tracking !== 'live') return Promise.resolve();
      tries += 1;
      return client.publishSceneEvent(key, data);
    };
    for (const minutes of [6, 5, 4]) {
      tries = 0;
      await publishSceneEvents(gladys, blueprint, 'Stop', [tram('A', minutes)], 'fr');
      counts.push(tries);
    }
    return counts;
  };
  answer = (request, response) => response.writeHead(503).end('busy');
  assert.deepEqual(await threeReads(10_000), [0, 1, 1], 'refused');
  answer = (request) => request.socket.destroy();
  assert.deepEqual(await threeReads(10_000), [0, 1, 0], 'connection cut');
  answer = () => {};
  assert.deepEqual(await threeReads(200), [0, 1, 0], 'no answer in time');
  server.closeAllConnections();
  await close();
  assert.deepEqual(await threeReads(10_000), [0, 1, 1], 'nobody listens');
});

test('an outage compares nothing across the hole, and repeats nothing', async () => {
  const read = follower();
  await read(tram('A', 6));
  assert.deepEqual(await read(tram('A', 5)), ['live:5', 'all:5']);
  forgetSceneReading(blueprint.key);
  assert.deepEqual(await read(tram('A', 3)), []);
  await read(tram('A', 6));
  assert.deepEqual(await read(tram('A', 3)), ['live:3', 'all:3']);
});

test('the scene is told whether the time is tracked or scheduled, in its language', async () => {
  const gladys = createFakeGladys();
  const publish = (minutes, realtime, language) =>
    publishSceneEvents(gladys, blueprint, 'Stop', [tram('A', minutes, realtime)], language);
  await publish(6, false, 'fr');
  await publish(5, false, 'fr');
  await publish(3, false, 'en');
  await publish(2, true, 'en');
  assert.deepEqual(
    gladys.sceneEvents.map(({ data }) =>
      [data.tracking, data.threshold, data.realtime, data.timing].join(' '),
    ),
    [
      'all 5 false prévu, non suivi',
      'all 3 false scheduled, not tracked',
      'live 2 true tracked live',
      'all 2 true tracked live',
      'live 3 true tracked live',
      'live 5 true tracked live',
    ],
  );
});

test('the departure trigger carries the stop device and the threshold as a string', async (t) => {
  await useTimetable(t);
  const gladys = createFakeGladys();
  // On its way, scheduled in 7.5 minutes; then the feed says 3 minutes early.
  const now = Date.now();
  const bus = { minutes: 7.5, startedAgo: 20 };
  stubFetch(world(now, [bus]));
  await pollDevice(gladys, { external_id: 'transit-stop:RKAP71' }, config);
  restoreFetch();
  stubFetch(world(now, [{ ...bus, delay: -180 }]));
  clearPollSchedule();
  clearRealtimeCache();
  await pollDevice(gladys, { external_id: 'transit-stop:RKAP71' }, config);

  assert.deepEqual(
    gladys.sceneEvents,
    ['live', 'all'].map((tracking) => ({
      key: SCENE_TRIGGERS.DEPARTURE_APPROACHING,
      data: {
        stop: 'transit-stop:RKAP71',
        stop_name: 'Poznań – Rondo Kaponiera RKAP71',
        route: '5',
        threshold: '5',
        tracking,
        minutes: 4,
        realtime: true,
        timing: 'suivi en direct',
      },
    })),
  );
});

test('scene action get_next_departures reads now and filters by route', async (t) => {
  await useTimetable(t);
  stubFetch(
    world(Date.now(), [
      { minutes: 1.5, route: '13' },
      { minutes: 6.5, route: '5' },
    ]),
  );
  const outputs = await SCENE_ACTIONS.get_next_departures(createFakeGladys(), {
    // "05" reads as the 5.
    fields: { stop: 'transit-stop:RKAP71', route: '05' },
    config,
  });
  assert.deepEqual(outputs, {
    route: '5',
    minutes: 6,
    realtime: true,
    timing: 'suivi en direct',
    following_minutes: null,
    following_realtime: null,
    summary: '5 6 min',
    count: 1,
  });
});

test('scene action get_next_departures says which times are only scheduled', async (t) => {
  const now = Date.now();
  const scheduled = { minutes: 3.5, delay: null };
  const run = async (departures, language = 'fr') => {
    restoreFetch();
    clearRealtimeCache();
    await useTimetable(t);
    stubFetch(world(now, departures));
    const { realtime, timing, following_realtime } = await SCENE_ACTIONS.get_next_departures(
      createFakeGladys(),
      { fields: { stop: 'transit-stop:RKAP71' }, config: { ...config, language } },
    );
    return [realtime, timing, following_realtime];
  };
  assert.deepEqual(await run([scheduled, { minutes: 9.5 }]), [false, 'prévu, non suivi', true]);
  assert.deepEqual(await run([{ minutes: 1.5 }, scheduled], 'en'), [true, 'tracked live', false]);
  assert.deepEqual(await run([{ minutes: 1.5, stop: 'POGL42' }]), [null, '', null]);
});
