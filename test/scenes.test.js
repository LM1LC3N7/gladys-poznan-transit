// -----------------------------------------------------------------------------
// Scene triggers (computed from one poll to the next) and scene actions.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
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

test('an event Gladys refused is sent at the next read; an outage repeats nothing', async () => {
  const gladys = createFakeGladys();
  const publish = (minutes) =>
    publishSceneEvents(gladys, blueprint, 'Stop', [tram('A', minutes)], 'fr');
  const accept = gladys.publishSceneEvent;
  await publish(6);
  gladys.publishSceneEvent = async () => {
    throw new Error('HTTP 503');
  };
  await publish(5);
  gladys.publishSceneEvent = accept;
  await publish(4);
  assert.deepEqual(sent(gladys), ['live:5', 'all:5']);

  // An outage: nothing is compared across the hole, nothing sent twice.
  forgetSceneReading(blueprint.key);
  await publish(3);
  assert.deepEqual(sent(gladys), ['live:5', 'all:5']);
  await publish(6);
  await publish(3);
  assert.deepEqual(sent(gladys), ['live:5', 'all:5', 'live:3', 'all:3']);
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
  // Scheduled in 7.5 minutes; then the feed says 3 minutes early.
  const now = Date.now();
  stubFetch(world(now, [{ minutes: 7.5 }]));
  await pollDevice(gladys, { external_id: 'transit-stop:RKAP71' }, config);
  restoreFetch();
  stubFetch(world(now, [{ minutes: 7.5, delay: -180 }]));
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
