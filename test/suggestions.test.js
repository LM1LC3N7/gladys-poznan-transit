// -----------------------------------------------------------------------------
// "Near my home": the stops suggested from the house location,
// and the connection status that tells the user what to do next.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { stopTimesPayload } from './helpers/fixtures.js';
import { normalizeConfig } from '../src/config.js';
import {
  clearSuggestions,
  getSuggestions,
  refreshSuggestions,
  suggestedStopLabel,
} from '../src/devices/suggestions.js';
import { buildDiscoveredDevices } from '../src/devices/index.js';
import { clearTransitousCache } from '../src/api/transitous.js';
import { stopListDate } from '../src/api/stops.js';
import { describeStatus, inventory } from '../src/status.js';

function routes() {
  return {
    '/v5/stoptimes': stopTimesPayload(Date.now(), [{ minutes: 3 }, { minutes: 9 }]),
  };
}

beforeEach(() => {
  clearSuggestions();
  clearTransitousCache();
});
afterEach(() => restoreFetch());

test('the closest stops are suggested, named the way people know them', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = normalizeConfig({ nearby_stops: 3 });

  const found = await refreshSuggestions(gladys, config);

  assert.equal(found.status, 'ok');
  // The poles of Rondo Kaponiera around the house, closest first.
  assert.deepEqual(
    found.stops.map((stop) => stop.id),
    ['RKAP71', 'RKAP72', 'RKAP45'],
  );

  // Without typing anything, the Discovery screen offers them.
  const names = buildDiscoveredDevices(gladys, config).map((device) => device.name);
  assert.match(names[0], /^Poznań – Rondo Kaponiera \(5 → Górczyn\)/);
  assert.ok(names.every((name) => name.startsWith('Poznań – ')));
});

test('no located house, no permission, nothing wanted: each has its own status', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = normalizeConfig({});

  gladys.houses = [{ id: 'h', name: 'Home', latitude: null, longitude: null }];
  assert.equal((await refreshSuggestions(gladys, config)).status, 'no_location');

  gladys.houses = new Error('HTTP 403');
  assert.equal((await refreshSuggestions(gladys, config)).status, 'no_house');

  const off = normalizeConfig({ nearby_stops: 0 });
  assert.equal((await refreshSuggestions(gladys, off)).status, 'disabled');
});

test('the logs never name the house', async (t) => {
  const lines = [];
  for (const stream of ['log', 'error']) {
    t.mock.method(console, stream, (...args) => lines.push(args.join(' ')));
  }
  stubFetch(routes());
  const gladys = createFakeGladys();
  gladys.houses = [{ ...gladys.houses[0], name: 'Chez les Kowalski' }];
  await refreshSuggestions(gladys, normalizeConfig({ nearby_stops: 2 }));
  assert.ok(lines.some((line) => line.endsWith('Near the house: 2 stop(s) suggested')));
  assert.doesNotMatch(lines.join('\n'), /Kowalski/);
});

test('a house far from the network gets nothing to suggest, without failing', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  gladys.houses = [{ id: 'h', name: 'Cottage', latitude: 51.18, longitude: -115.57 }];
  const found = await refreshSuggestions(gladys, normalizeConfig({}));
  assert.equal(found.status, 'ok');
  assert.deepEqual(getSuggestions().stops, []);
});

test('a name the user typed is never prefixed', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = normalizeConfig({ stops: 'RKAP71:My tram, POGL42@171', nearby_stops: 0 });
  await refreshSuggestions(gladys, config);
  assert.deepEqual(
    buildDiscoveredDevices(gladys, config).map((device) => device.name),
    ['My tram', 'Poznań – Poznań Główny POGL42 (171)'],
  );
});

test('a suggested label: the name, then the first routes and their direction', () => {
  assert.equal(suggestedStopLabel({ code: '1', name: 'Main St' }, null), 'Main St');
  assert.equal(suggestedStopLabel({ code: '1', name: '' }, null), '1');
  const busy = {
    name: 'Hub',
    routes: Array.from({ length: 12 }, (_, index) => ({
      route: String(index + 1),
      headsigns: ['Somewhere far away'],
    })),
  };
  const label = suggestedStopLabel({ code: '1', name: 'Hub' }, busy);
  assert.match(label, /^Hub \(1 → Somewhere far away, 2 → Somewhere far away, …\)$/);
});

test('status: nothing found asks to locate the house', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  gladys.houses = [];
  const nothing = normalizeConfig({});
  await refreshSuggestions(gladys, nothing);
  const status = describeStatus(gladys, nothing);
  assert.equal(status.connected, false);
  assert.match(status.message.fr, /Paramètres → Maisons/);
  assert.ok(status.message.fr.endsWith(CREDIT.fr), status.message.fr);
});

/** No timetable read here: the stops come from the list of the image, dated. */
const CREDIT = {
  en: `Source: ZTM Poznań, stop list published on ${stopListDate()}, processed by this integration.`,
  fr: `Source : ZTM Poznań, liste des arrêts publiée le ${stopListDate().split('-').reverse().join('/')}, traitée par cette intégration.`,
};

test('status: devices waiting point to the Discovery tab, no key to ask for', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = normalizeConfig({ nearby_stops: 2 });
  await refreshSuggestions(gladys, config);

  const status = describeStatus(gladys, config);
  assert.equal(status.connected, true);
  assert.equal(
    status.message.fr,
    'Prêt : 2 arrêts à ajouter. Ouvrez l’onglet « Découverte » de cette ' +
      `intégration et cliquez sur « Ajouter ». ${CREDIT.fr}`,
  );
});

test('status: once everything is added, what is watched (no quota to count)', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = normalizeConfig({ nearby_stops: 1 });
  await refreshSuggestions(gladys, config);
  gladys.devices = buildDiscoveredDevices(gladys, config);

  const status = describeStatus(gladys, config);
  assert.equal(status.message.en, `Connected. Watching 1 stop. ${CREDIT.en}`);
  assert.equal(status.message.fr, `Connecté. Surveille 1 arrêt. ${CREDIT.fr}`);
});

test('status: the open feed never waits for a key', () => {
  const config = normalizeConfig({ stops: 'RKAP71', schedule_without_key: false });
  const status = describeStatus(createFakeGladys(), config);
  assert.equal(status.connected, true);
  assert.doesNotMatch(status.message.en, /key/);
});

test('inventory', () => {
  assert.deepEqual(inventory(3), { en: '3 stops', fr: '3 arrêts' });
  assert.deepEqual(inventory(1), { en: '1 stop', fr: '1 arrêt' });
});
