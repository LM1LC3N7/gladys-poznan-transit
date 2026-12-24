// -----------------------------------------------------------------------------
// Devices: discovery payloads, polling, publication, manifest actions.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { FEED, stopTimesPayload, useTimetable, world } from './helpers/fixtures.js';
import { GLADYS_POLL_FREQUENCIES_MS, normalizeConfig } from '../src/config.js';
import {
  ACTIONS,
  buildBlueprints,
  buildDiscoveredDevices,
  findSelectedBlueprint,
  DeviceSelectionError,
  pollDevice,
  refreshDeviceNow,
} from '../src/devices/index.js';
import { NO_DEPARTURE_MINUTES } from '../src/devices/stop.js';
import { assertCoreDevice } from './helpers/coreFeature.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';
import { clearStateCache } from '../src/devices/stateCache.js';
import { clearPublishReports } from '../src/devices/publish.js';
import { clearReadings } from '../src/devices/readings.js';
import { clearSceneMemory } from '../src/scenes/triggers.js';
import { clearRealtimeCache } from '../src/api/realtime.js';
import { clearTransitousCache } from '../src/api/transitous.js';
import { clearSuggestions } from '../src/devices/suggestions.js';

// No key: the Poznań feed is open.
const config = normalizeConfig({
  stops: 'RKAP71, POGL42@171:Bus to work',
  max_departures: 2,
  language: 'fr',
});

/** One tram of the 5 at RKAP71, a bus of the 171 at POGL42. */
function routes(extra = {}) {
  return {
    ...world(Date.now(), [
      { minutes: 3.1 },
      { minutes: 5.5, stop: 'POGL42', route: '171', headsign: 'Os. Sobieskiego' },
      { minutes: 8.5, stop: 'POGL42', route: '182', headsign: 'Os. Sobieskiego' },
    ]),
    '/v5/stoptimes': stopTimesPayload(Date.now(), [{ minutes: 3 }]),
    ...extra,
  };
}

beforeEach(() => {
  clearPollSchedule();
  clearStateCache();
  clearPublishReports();
  clearReadings();
  clearSceneMemory();
  clearRealtimeCache();
  clearTransitousCache();
  clearSuggestions();
});
afterEach(() => restoreFetch());

test('one device per watched stop, and nothing else', () => {
  const gladys = createFakeGladys();
  const devices = buildDiscoveredDevices(gladys, config);
  assert.deepEqual(
    devices.map((device) => device.name),
    ['Poznań – Rondo Kaponiera RKAP71', 'Bus to work'],
  );
  assert.deepEqual(
    devices.map((device) => device.external_id),
    ['transit-stop:RKAP71', 'transit-stop:POGL42@171'],
  );
});

test('every discovery payload is one the core accepts', () => {
  const gladys = createFakeGladys();
  for (const device of buildDiscoveredDevices(gladys, config)) {
    assert.ok(GLADYS_POLL_FREQUENCIES_MS.includes(device.poll_frequency), device.name);
    assert.equal(device.should_poll, true, `${device.name} must be scheduled by the core`);
    const ids = new Set();
    for (const feature of device.features) {
      // t_device_feature.min / max are NOT NULL in the core.
      assert.equal(typeof feature.min, 'number', `${feature.name} needs a min`);
      assert.equal(typeof feature.max, 'number', `${feature.name} needs a max`);
      assert.equal(feature.read_only, true);
      assert.ok(!ids.has(feature.external_id), `duplicate feature ${feature.external_id}`);
      ids.add(feature.external_id);
    }
  }
  // 2 departures x (minutes + route) + summary.
  assert.equal(buildDiscoveredDevices(gladys, config)[0].features.length, 5);
});

test('every feature of every device kind has a numeric min and max and the other core fields', () => {
  const gladys = createFakeGladys();
  let features = 0;
  for (const language of ['en', 'fr']) {
    for (let max = 1; max <= 5; max += 1) {
      const cfg = normalizeConfig({ ...config, max_departures: max, language });
      for (const device of buildDiscoveredDevices(gladys, cfg)) {
        features += assertCoreDevice(device, `${device.name} ${max} ${language}`);
      }
    }
  }
  // Per language: two stops of 2 x max + 1 features for max = 1..5.
  assert.equal(features, 2 * 2 * (3 + 5 + 7 + 9 + 11));
});

test('feature names follow the configured language', () => {
  const gladys = createFakeGladys();
  const [stop] = buildDiscoveredDevices(gladys, normalizeConfig({ ...config, language: 'en' }));
  assert.equal(stop.features[0].name, 'Next departure');
  const [arret] = buildDiscoveredDevices(gladys, config);
  assert.equal(arret.features[0].name, 'Prochain passage');
});

test('polling a stop publishes the board, and the sentinel for missing departures', async (t) => {
  await useTimetable(t);
  stubFetch(routes());
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: 'transit-stop:RKAP71' }, config);

  const byFeature = Object.fromEntries(
    gladys.published.map((state) => [state.featureExternalId, state.state ?? state.text]),
  );
  assert.equal(byFeature['transit-stop:RKAP71:departure_1'], 3);
  assert.equal(byFeature['transit-stop:RKAP71:departure_1_route'], '5');
  assert.equal(byFeature['transit-stop:RKAP71:departure_2'], NO_DEPARTURE_MINUTES);
  assert.equal(byFeature['transit-stop:RKAP71:departure_2_route'], '');
  assert.equal(byFeature['transit-stop:RKAP71:departures'], '5 3 min');
});

test('the ticks inside the refresh interval do not read the API again', async (t) => {
  await useTimetable(t);
  const calls = stubFetch(routes());
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: 'transit-stop:RKAP71' }, config);
  await pollDevice(gladys, { external_id: 'transit-stop:RKAP71' }, config);
  const reads = () => calls.filter((call) => call.url.includes(FEED)).length;
  assert.equal(reads(), 1);

  // A device just created is read right away, whole.
  clearRealtimeCache();
  const before = gladys.published.length;
  await refreshDeviceNow(gladys, { external_id: 'transit-stop:RKAP71' }, config);
  assert.equal(reads(), 2);
  assert.equal(gladys.published.length - before, 5);
});

test('unchanged values are not published twice', async (t) => {
  await useTimetable(t);
  stubFetch(routes());
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: 'transit-stop:POGL42@171' }, config);
  clearPollSchedule();
  clearRealtimeCache();
  const before = gladys.published.length;
  await pollDevice(gladys, { external_id: 'transit-stop:POGL42@171' }, config);
  assert.equal(gladys.published.length, before);
});

test('a device removed from the configuration is ignored', async () => {
  const calls = stubFetch({});
  await pollDevice(createFakeGladys(), { external_id: 'transit-stop:00000' }, config);
  assert.equal(calls.length, 0);
});

test('a filtered pole reads the real time, its filter on the route', async (t) => {
  await useTimetable(t);
  const calls = stubFetch(routes());
  const gladys = createFakeGladys();
  const platform = normalizeConfig({ stops: 'POGL42@171' });
  const [blueprint] = buildBlueprints(gladys, platform);
  assert.equal(blueprint.pollIntervalMs(platform), 60_000);
  const board = await blueprint.read(platform);
  // The 182 calls at the same pole: the filter keeps the 171 only.
  assert.deepEqual(
    board.map((departure) => [departure.route, departure.realtime]),
    [['171', true]],
  );
  assert.ok(calls.every((call) => !call.url.includes('/v5/stoptimes')));
});

test('a stop code missing from the stop table says so', async () => {
  const unknown = normalizeConfig({ stops: 'XXXX99' });
  const [blueprint] = buildBlueprints(createFakeGladys(), unknown);
  await assert.rejects(blueprint.read(unknown), (err) =>
    /n’est pas dans la liste des arrêts Poznań GTFS/.test(err.userMessage.fr),
  );
});

test('a widget pointing at nothing gets an explanation', () => {
  const gladys = createFakeGladys();
  assert.throws(
    () => findSelectedBlueprint(gladys, '', config, 'transit-stop'),
    (err) => err instanceof DeviceSelectionError && /Choose a stop/.test(err.userMessage.en),
  );
});

test('an open feed has no key to test: no such button', () => {
  assert.equal(ACTIONS.test_api_key, undefined);
  assert.equal(ACTIONS.search_bike_stations, undefined);
  assert.equal(typeof ACTIONS.search_stops, 'function');
});

test('a created device keeps refreshing once it is neither typed nor suggested', async (t) => {
  await useTimetable(t);
  stubFetch(routes());
  const gladys = createFakeGladys();
  const empty = normalizeConfig({});
  gladys.devices = [
    {
      external_id: 'transit-stop:RKAP71@5',
      name: 'Bus to work',
      params: [
        { name: 'stop_code', value: 'RKAP71' },
        { name: 'routes', value: '5' },
      ],
    },
  ];
  assert.deepEqual(
    buildDiscoveredDevices(gladys, empty).map((device) => device.external_id),
    ['transit-stop:RKAP71@5'],
  );
  // Not in the configuration, yet decoded: its board is not empty.
  await pollDevice(gladys, { external_id: 'transit-stop:RKAP71@5' }, empty);
  const first = gladys.published.find((state) => state.featureExternalId.endsWith(':departure_1'));
  assert.equal(first.state, 3);
});

test('the real time needs no key, is read every minute, and cannot be turned off', async (t) => {
  await useTimetable(t);
  const calls = stubFetch(routes());
  const gladys = createFakeGladys();
  const off = normalizeConfig({ stops: 'RKAP71', schedule_without_key: false });
  const [stop] = buildDiscoveredDevices(gladys, off);
  assert.equal(stop.poll_frequency, 60_000);
  const [blueprint] = buildBlueprints(gladys, off);
  assert.equal(blueprint.pollIntervalMs(off), 60_000);
  const board = await blueprint.read(off);
  assert.equal(board[0].route, '5');
  assert.equal(board[0].realtime, true);
  // Transitous is not asked for the board.
  assert.ok(calls.every((call) => !call.url.includes('/v5/stoptimes')));
});

test('search_stops lists the codes with the directions of their routes', async () => {
  stubFetch({ '/v5/stoptimes': stopTimesPayload(Date.now(), [{ minutes: 3 }]) });
  const message = await ACTIONS.search_stops(createFakeGladys(), {
    fields: { query: 'rondo kaponiera' },
    config,
  });
  assert.match(message.fr, /^Collez un code dans « Arrêts »/);
  assert.match(message.fr, /RKAP71 — Rondo Kaponiera \(5 → Górczyn\)/);
});

test('search_stops still lists the stops when Transitous does not answer', async () => {
  stubFetch({ '/v5/stoptimes': { status: 503, body: '' } });
  const message = await ACTIONS.search_stops(createFakeGladys(), {
    fields: { query: 'RKAP71' },
    config,
  });
  assert.match(message.en, /^RKAP71 — Rondo Kaponiera$/m);
  const none = await ACTIONS.search_stops(createFakeGladys(), {
    fields: { query: 'zzzz qqqq' },
    config,
  });
  assert.match(none.en, /No Poznań GTFS stop matches/);
});
