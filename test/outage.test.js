// -----------------------------------------------------------------------------
// What the devices show when the sources go wrong: one that keeps failing
// leaves 999 and "no data" on screen, not the last values.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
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
  OUTAGE_AFTER_FAILURES,
  OUTAGE_AFTER_MS,
  recordReadFailure,
  recordReadSuccess,
  setOutageListener,
} from '../src/devices/outage.js';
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

/** Poll a device as if its interval had elapsed. */
async function poll(gladys, externalId) {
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
});
afterEach(() => {
  restoreFetch();
  setOutageListener(null);
});

// --- I2: a source that keeps failing -------------------------------------------

test('an outage starts at the third failure in a row, or 5 minutes after the first', () => {
  assert.equal(OUTAGE_AFTER_FAILURES, 3);
  assert.deepEqual(recordReadFailure('a', null, 0), { entered: false, inOutage: false });
  assert.deepEqual(recordReadFailure('a', null, 1), { entered: false, inOutage: false });
  assert.deepEqual(recordReadFailure('a', null, 2), { entered: true, inOutage: true });
  assert.deepEqual(recordReadFailure('a', null, 3), { entered: false, inOutage: true });

  recordReadFailure('b', null, 0);
  assert.equal(recordReadFailure('b', null, OUTAGE_AFTER_MS - 1).entered, false);
  recordReadSuccess('b');
  recordReadFailure('b', null, OUTAGE_AFTER_MS);
  // A success in between starts the count again.
  assert.equal(recordReadFailure('b', null, OUTAGE_AFTER_MS + 1).inOutage, false);

  recordReadFailure('c', null, 0);
  assert.equal(recordReadFailure('c', null, OUTAGE_AFTER_MS).entered, true);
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
  // Two failures: the last values stand (one timeout must not blank a board).
  await poll(gladys, STOP_ID);
  await poll(gladys, STOP_ID);
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 2);
  assert.equal(reports, 0);
  // The third: unknown everywhere, and the status line told.
  const err = await poll(gladys, STOP_ID);
  assert.ok(err instanceof Error);
  assert.equal(calls.length, 1, 'the paused source is not asked again');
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
  for (let i = 0; i < OUTAGE_AFTER_FAILURES; i += 1) {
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
  for (let i = 0; i < OUTAGE_AFTER_FAILURES; i += 1) {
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
  // … and once added, unknown after three reads, the status line telling why.
  gladys.devices = [{ external_id: device.external_id, name: device.name, params: device.params }];
  for (let i = 0; i < OUTAGE_AFTER_FAILURES; i += 1) {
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
