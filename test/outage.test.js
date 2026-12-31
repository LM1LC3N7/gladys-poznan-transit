// -----------------------------------------------------------------------------
// What the devices show when the sources go wrong: one that keeps failing
// leaves 999 and "no data" on screen, not the last values.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { FEED, useTimetable, world } from './helpers/fixtures.js';
import { normalizeConfig } from '../src/config.js';
import { buildDiscoveredDevices, pollDevice } from '../src/devices/index.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';
import { clearStateCache } from '../src/devices/stateCache.js';
import { clearReadings } from '../src/devices/readings.js';
import {
  clearOutages,
  LONG_FAILURE_MS,
  OUTAGE_AFTER_MS,
  outageOf,
  recordReadFailure,
  recordReadSuccess,
  setOutageListener,
} from '../src/devices/outage.js';
import { PublishError } from '../src/devices/publish.js';
import { NO_DATA_SUMMARY, NO_DEPARTURE_MINUTES } from '../src/devices/stop.js';
import { clearSceneMemory } from '../src/scenes/triggers.js';
import { clearRealtimeCache } from '../src/api/realtime.js';

import { clearPauses } from '../src/api/http.js';
import { attribution, describeStatus } from '../src/status.js';

const STOP_ID = 'transit-stop:RKAP71';
const OTHER_ID = 'transit-stop:POGL42';

const config = normalizeConfig({ stops: 'RKAP71, POGL42', language: 'fr', max_departures: 2 });

function createdGladys() {
  const gladys = createFakeGladys();
  gladys.devices = ['RKAP71', 'POGL42'].map((code) => ({
    external_id: `transit-stop:${code}`,
    name: code,
    params: [
      { name: 'stop_code', value: code },
      { name: 'routes', value: '' },
    ],
  }));
  return gladys;
}

const lastText = (gladys, feature) =>
  gladys.published.filter((entry) => entry.featureExternalId === feature).at(-1)?.text;
const lastState = (gladys, feature) =>
  gladys.published.filter((entry) => entry.featureExternalId === feature).at(-1)?.state;

const MINUTE = 60_000;
/** The failures, a minute apart, that make an outage: the last one is 3 minutes after the first. */
const OUTAGE_POLLS = 4;
/** The monotonic clock, which moves by a minute at each poll. */
let polls = 0;
const realNow = performance.now.bind(performance);

/** Poll a device a minute later, its interval elapsed. */
async function poll(gladys, externalId) {
  polls += 1;
  clearPollSchedule();
  return pollDevice(gladys, { external_id: externalId }, config).then(
    () => 'ok',
    (err) => err,
  );
}

beforeEach(() => {
  clearPollSchedule();
  clearStateCache();
  clearReadings();
  clearSceneMemory();
  clearRealtimeCache();
  clearOutages();
  setOutageListener(null);
  mock.method(performance, 'now', () => realNow() + polls * MINUTE);
});
afterEach(() => {
  mock.restoreAll();
  restoreFetch();
  setOutageListener(null);
});

// --- I2: a source that keeps failing -------------------------------------------

test('an outage takes three failures in a row, and three minutes since the first', () => {
  const failure = (key, now) => recordReadFailure(key, null, now);
  const no = { entered: false, inOutage: false, long: false };
  // Every 30 seconds: a hole of a minute and a half is not one.
  for (let now = 0; now < 180_000; now += 30_000) assert.deepEqual(failure('a', now), no);
  assert.deepEqual(failure('a', 180_000), { entered: true, inOutage: true, long: false });
  const later = { entered: false, inOutage: true };
  assert.deepEqual(failure('a', LONG_FAILURE_MS - 1), { ...later, long: false });
  assert.deepEqual(failure('a', LONG_FAILURE_MS), { ...later, long: true });

  // Two failures are not one, however far apart: the third is.
  failure('b', 0);
  assert.deepEqual(failure('b', LONG_FAILURE_MS), no);
  assert.equal(failure('b', LONG_FAILURE_MS + 1).entered, true);

  // A tick may be a little early, and a good read starts the count again.
  for (const now of [0, 1]) failure('c', now);
  assert.equal(failure('c', OUTAGE_AFTER_MS - 1).inOutage, false);
  assert.equal(recordReadSuccess('c'), false);
  for (const now of [0, 1]) failure('c', OUTAGE_AFTER_MS + now);
  assert.equal(failure('c', 2 * OUTAGE_AFTER_MS - 1).inOutage, false);
  assert.equal(failure('c', 2 * OUTAGE_AFTER_MS).entered, true);
  assert.equal(recordReadSuccess('c'), true);
});

test('an outage is explained by its last failure, not by an earlier one', () => {
  const paused = { en: 'Paused.', fr: 'En pause.' };
  const refused = { en: 'Refused.', fr: 'Refusé.' };
  recordReadFailure('a', { userMessage: paused }, 0);
  recordReadFailure('a', { userMessage: paused }, 1);
  recordReadFailure('a', { userMessage: refused }, OUTAGE_AFTER_MS);
  assert.deepEqual(outageOf(['a']), { keys: ['a'], userMessage: refused });
  recordReadFailure('a', new Error('HTTP 500'), OUTAGE_AFTER_MS + 1);
  assert.equal(outageOf(['a']).userMessage, undefined);
});

const DOWN = { [FEED]: { status: 503, body: 'down' } };

test('a stop whose feed keeps failing shows 999, no route and "no data", then recovers', async (t) => {
  await useTimetable(t);
  const gladys = createdGladys();
  let reports = 0;
  setOutageListener(() => {
    reports += 1;
  });
  const up = world(Date.now(), [{ minutes: 2.5 }]);
  stubFetch(up);
  assert.equal(await poll(gladys, OTHER_ID), 'ok');
  assert.equal(await poll(gladys, STOP_ID), 'ok');
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 2);
  assert.equal(lastText(gladys, `${STOP_ID}:departure_1_route`), '5');

  restoreFetch();
  const calls = stubFetch(DOWN);
  clearRealtimeCache();
  // Two minutes: the last values stand (one timeout must not blank a board).
  for (let i = 1; i < OUTAGE_POLLS; i += 1) await poll(gladys, STOP_ID);
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 2);
  assert.equal(reports, 0);
  // Three: unknown everywhere, and the status line told.
  const err = await poll(gladys, STOP_ID);
  assert.ok(err instanceof Error);
  assert.equal(calls.length, 3, 'the paused source is not asked each time');
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), NO_DEPARTURE_MINUTES);
  assert.equal(lastState(gladys, `${STOP_ID}:departure_2`), NO_DEPARTURE_MINUTES);
  assert.equal(lastText(gladys, `${STOP_ID}:departure_1_route`), '');
  assert.equal(lastText(gladys, `${STOP_ID}:departures`), NO_DATA_SUMMARY.fr);
  assert.equal(reports, 1);
  const published = gladys.published.length;
  await poll(gladys, STOP_ID);
  assert.equal(gladys.published.length, published, 'the unknown states are published once');

  // The status line names it, and still attributes what the other shows (M4).
  const status = describeStatus(gladys, config);
  assert.equal(status.connected, true, 'the other stop still shows its values');
  assert.match(status.message.fr, /prochain essai/);
  assert.match(status.message.fr, /1 appareil/);
  assert.match(status.message.en, /1 device\(s\) show/);
  assert.ok(status.message.en.endsWith(attribution().en), status.message.en);
  assert.ok(status.message.fr.endsWith(attribution().fr), status.message.fr);
  assert.match(attribution().fr, /horaires publiés le 23\/12\/2026/);

  // Back: real values again, and the status line told.
  restoreFetch();
  stubFetch(up);
  clearPauses();
  assert.equal(await poll(gladys, STOP_ID), 'ok');
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 2);
  assert.equal(reports, 2);
  assert.doesNotMatch(describeStatus(gladys, config).message.fr, /prochain essai/);
});

test('every created device in outage: the integration is not "connected"', async (t) => {
  await useTimetable(t);
  const gladys = createdGladys();
  stubFetch({ ...world(Date.now(), []), ...DOWN });
  for (let i = 0; i < OUTAGE_POLLS; i += 1) {
    await poll(gladys, STOP_ID);
    await poll(gladys, OTHER_ID);
  }
  const status = describeStatus(gladys, config);
  assert.equal(status.connected, false);
  assert.match(status.message.en, /Every device shows/);
  assert.ok(status.message.en.endsWith(attribution().en), status.message.en);
  assert.ok(status.message.fr.endsWith(attribution().fr), status.message.fr);
});

test('the timetable missing is an outage too, never an empty board', async (t) => {
  await useTimetable(t);
  const gladys = createdGladys();
  stubFetch({ ...world(Date.now(), []), '/gtfsfiles/': { status: 503, body: 'down' } });
  for (let i = 0; i < OUTAGE_POLLS; i += 1) {
    assert.ok((await poll(gladys, STOP_ID)) instanceof Error);
  }
  assert.equal(lastText(gladys, `${STOP_ID}:departures`), NO_DATA_SUMMARY.fr);
  assert.match(describeStatus(gladys, config).message.fr, /horaires .* n’ont pas pu être lus/);
});

test('a pole missing from the stop list: offered, then 999 and what to do', async (t) => {
  await useTimetable(t);
  const typed = normalizeConfig({ stops: 'NOWY01', nearby_stops: 0, language: 'en' });
  const gladys = createFakeGladys();
  const calls = stubFetch(world(Date.now(), []));
  // What docs/en.md says of it: offered in Discovery under its code…
  const [device] = buildDiscoveredDevices(gladys, typed);
  assert.equal(device.name, 'Poznań – stop NOWY01');
  assert.match(describeStatus(gladys, typed).message.en, /^Ready: 1 stop to add/);
  // … and once added, unknown after three minutes, the status line telling why.
  gladys.devices = [{ external_id: device.external_id, name: device.name, params: device.params }];
  for (let i = 0; i < OUTAGE_POLLS; i += 1) {
    polls += 1;
    clearPollSchedule();
    await assert.rejects(pollDevice(gladys, gladys.devices[0], typed), /Unknown stop NOWY01/);
  }
  assert.equal(lastState(gladys, `${device.external_id}:departure_1`), NO_DEPARTURE_MINUTES);
  assert.match(
    describeStatus(gladys, typed).message.en,
    /^Stop NOWY01 is not in the Poznań GTFS stop list: .*update the integration/,
  );
  assert.equal(calls.length, 0);
});

// --- The scenes and the other devices, across a failure -------------------------

/** The source with one vehicle at the stop, this many minutes away. */
const START = Date.now();
// Late, never early: nobody leaves the first stop ahead of time.
const busIn = (minutes) => world(START, [{ minutes: -1, delay: Math.round((minutes + 1) * 60) }]);
const FAILING = DOWN;

/** Poll the stop a minute later, its source asked again. */
async function read(gladys, routes) {
  clearRealtimeCache();
  stubFetch(routes);
  return poll(gladys, STOP_ID);
}

const thresholdsOf = (gladys) =>
  gladys.sceneEvents
    .filter(({ data }) => data.tracking !== 'all')
    .map(({ data }) => data.threshold);

test('a hole of 5 minutes loses no approach, a longer one announces none late', async (t) => {
  await useTimetable(t);
  for (const [failures, expected] of [
    [3, ['5', '10', '3']],
    [5, ['5', '10', '3']],
    [6, ['3']],
  ]) {
    clearSceneMemory();
    clearOutages();
    const gladys = createdGladys();
    // Due in 12 minutes, then 4 after the hole: 10 and 5 are crossed in it.
    assert.equal(await read(gladys, busIn(12.5)), 'ok');
    for (let i = 0; i < failures; i += 1) await read(gladys, FAILING);
    assert.equal(await read(gladys, busIn(4.5)), 'ok');
    await read(gladys, busIn(3.5));
    await read(gladys, busIn(3.5));
    assert.deepEqual(thresholdsOf(gladys), expected, `${failures} failures`);
  }
});

test('a vehicle gone during a failure is not announced when the source is back', async (t) => {
  await useTimetable(t);
  const gladys = createdGladys();
  for (const failures of [1, 3]) {
    clearSceneMemory();
    clearOutages();
    await read(gladys, busIn(3.5));
    for (let i = 0; i < failures; i += 1) await read(gladys, FAILING);
    assert.equal(await read(gladys, busIn(-0.2)), 'ok');
    assert.deepEqual(thresholdsOf(gladys), [], `${failures} failures`);
  }
});

test('Gladys refusing the states is no outage of the source', async (t) => {
  await useTimetable(t);
  const gladys = createdGladys();
  const accept = gladys.publishStates;
  const refuse = async () => {
    throw new Error('Gladys is restarting');
  };
  gladys.publishStates = refuse;
  for (let i = 0; i < OUTAGE_POLLS + 1; i += 1) {
    const err = await read(gladys, busIn(12.5));
    assert.ok(err instanceof PublishError);
    assert.equal(err.message, 'Gladys is restarting');
  }
  const key = STOP_ID;
  assert.deepEqual(outageOf([key]).keys, []);
  // The source fails: its outage, whatever Gladys does, and over at the first good read.
  for (let i = 0; i < OUTAGE_POLLS; i += 1) {
    assert.ok(!((await read(gladys, FAILING)) instanceof PublishError));
  }
  assert.deepEqual(outageOf([key]).keys, [key]);
  assert.ok((await read(gladys, busIn(12.5))) instanceof PublishError);
  assert.deepEqual(outageOf([key]).keys, []);
  gladys.publishStates = accept;
  assert.equal(await read(gladys, busIn(12.5)), 'ok');
});

test('one stop in error: the other one reads, and starts its scenes', async (t) => {
  await useTimetable(t);
  const other = 'NOWHERE1';
  const gladys = createdGladys();
  gladys.devices.push({
    external_id: `transit-stop:${other}`,
    name: 'Unknown stop',
    params: [
      { name: 'stop_code', value: other },
      { name: 'routes', value: '' },
    ],
  });
  for (const minutes of [12.5, 11.5, 10.5, 9.5, 8.5, 7.5]) {
    assert.equal(await read(gladys, busIn(minutes)), 'ok');
    assert.ok((await poll(gladys, `transit-stop:${other}`)) instanceof Error);
  }
  assert.deepEqual(thresholdsOf(gladys), ['10']);
  assert.deepEqual(outageOf([STOP_ID, `transit-stop:${other}`]).keys, [`transit-stop:${other}`]);
  assert.equal(describeStatus(gladys, config).connected, true);
});
