// -----------------------------------------------------------------------------
// Dashboard widgets: every content must pass the SDK's own validator (the
// vocabulary and the budget the core enforces), and no failure may reach the
// dashboard as an exception.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { validateWidgetContent } from '@gladysassistant/integration-sdk';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { FEED, useTimetable, world } from './helpers/fixtures.js';
import { normalizeConfig } from '../src/config.js';
import { clearReadings } from '../src/devices/readings.js';
import { clearRealtimeCache } from '../src/api/realtime.js';
import { departuresContent } from '../src/widgets/index.js';
import { truncate, WIDGETS } from '../src/widgets/index.js';

const config = normalizeConfig({ stops: 'RKAP71', language: 'fr' });

function routes(extra = {}) {
  return {
    ...world(
      Date.now(),
      Array.from({ length: 12 }, (_, index) => ({
        minutes: 1.1 + index * 4,
        route: index % 2 ? '13' : '5',
        delay: index === 3 ? 600 : index === 5 ? null : 0,
      })),
    ),
    ...extra,
  };
}

function assertValid(content) {
  assert.deepEqual(validateWidgetContent(content), []);
}

beforeEach(() => {
  clearReadings();
  clearRealtimeCache();
});
afterEach(() => restoreFetch());

test('the departures board is valid and capped', async (t) => {
  await useTimetable(t);
  stubFetch(routes());
  const content = await WIDGETS.departures(createFakeGladys(), {
    settings: { stop: 'transit-stop:RKAP71' },
    config,
  });
  assertValid(content);
  const board = content.components.find((component) => component.type === 'status');
  assert.equal(board.items.length, 8);
  // Ten minutes late: the third to leave, five places down.
  const colors = board.items.map((item) => item.color);
  assert.equal(colors.filter((color) => color === 'warning').length, 1);
  // A trip the feed does not know keeps its scheduled time, marked "~".
  const scheduled = board.items.filter((item) => item.color === 'neutral');
  assert.equal(scheduled.length, 1);
  assert.match(scheduled[0].value, /^~\d+ min$/);
  assert.deepEqual(Object.keys(WIDGETS), ['departures']);
});

test('failures become a card that says what is wrong', async (t) => {
  await useTimetable(t);
  stubFetch(routes({ [FEED]: { status: 403, body: '' } }));
  const refused = await WIDGETS.departures(createFakeGladys(), {
    settings: { stop: 'transit-stop:RKAP71' },
    config,
  });
  assertValid(refused);
  // An open feed: nothing about a key.
  assert.match(refused.components[0].text.en, /could not be read right now/);

  const unset = await WIDGETS.departures(createFakeGladys(), { settings: {}, config });
  assertValid(unset);
  assert.match(unset.components[0].text.en, /Choose a stop/);
});

test('a slow API gets a loading card rather than a dashboard error', async (t) => {
  await useTimetable(t);
  // An answer that comes, but long after the card's deadline.
  globalThis.fetch = () =>
    new Promise((resolve) =>
      setTimeout(() => resolve({ ok: false, status: 503, text: async () => '' }), 100),
    );
  const content = await WIDGETS.departures(
    createFakeGladys(),
    { settings: { stop: 'transit-stop:RKAP71' }, config },
    { deadlineMs: 10 },
  );
  assertValid(content);
  assert.match(content.components[0].text.en, /longer than usual/);
});

test('truncate', () => {
  assert.equal(truncate('abc', 5), 'abc');
  assert.equal(truncate('abcdef', 5), 'abcd…');
});

test('a scheduled board is grey, marked "~", and asks for no key', () => {
  const now = Math.floor(Date.now() / 1000);
  const content = departuresContent('Arrêt', [
    { route: '5', headsign: 'Górczyn', minutes: 5, time: now + 300, realtime: false },
  ]);
  assertValid(content);
  const board = content.components.find((component) => component.type === 'status');
  assert.equal(board.items[0].color, 'neutral');
  assert.match(board.items[0].value, /^~5 min$/);
  assert.equal(content.components.at(-1).text.fr, '~ horaire prévu.');
});

test('an empty board says so', () => {
  const content = departuresContent('Arrêt', []);
  assertValid(content);
  assert.match(content.components[1].text.fr, /Aucun passage/);
});
