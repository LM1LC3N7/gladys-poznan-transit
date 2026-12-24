// -----------------------------------------------------------------------------
// Configuration: defaults, type coercion, watch-list mini-syntax.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CONFIG,
  departuresSource,
  estimatedDailyRequests,
  gladysPollFrequency,
  hasApiKey,
  hasRealtime,
  normalizeConfig,
  parseStopEntry,
  stopPlatformId,
} from '../src/config.js';

test('an empty configuration gets the defaults and watches nothing', () => {
  const config = normalizeConfig();
  assert.equal(config.departures_poll_frequency, DEFAULT_CONFIG.departures_poll_frequency);
  assert.equal(config.language, 'en');
  assert.deepEqual(config.watched, { stops: [] });
  assert.equal(hasApiKey(config), false);
  // The Poznań feed is open: real time without any key.
  assert.equal(hasRealtime(config), true);
  assert.equal(departuresSource(config), 'realtime');
  assert.equal(config.nearby_stops, 3);
});

test('the stop syntax: code, route filter, custom name', () => {
  assert.deepEqual(parseStopEntry('RKAP71'), { id: 'RKAP71', routes: [], name: null });
  // The code of the table, however it was typed: one stop, one device.
  assert.deepEqual(parseStopEntry('rkap71@5'), { id: 'RKAP71', routes: ['5'], name: null });
  // A code the table does not know is kept as typed (reported unknown later).
  assert.deepEqual(parseStopEntry('99999'), { id: '99999', routes: [], name: null });
  assert.deepEqual(parseStopEntry(' POGL42 @ 171 | 0163 | t7 : Bus to work '), {
    id: 'POGL42',
    // "0163" is the 163: leading zeros are dropped.
    routes: ['171', '163', 'T7'],
    name: 'Bus to work',
  });
  // The name may hold an '@': the name is cut first.
  assert.deepEqual(parseStopEntry('POGL42:Me@home'), {
    id: 'POGL42',
    routes: [],
    name: 'Me@home',
  });
  assert.equal(parseStopEntry('@24'), null);
});

test('lists accept commas, semicolons and new lines, and drop duplicates', () => {
  const config = normalizeConfig({
    stops: 'RKAP71;POGL42@171\nRKAP45, pogl42@171; rkap45',
  });
  assert.deepEqual(config.watched.stops.map(stopPlatformId), ['RKAP71', 'POGL42@171', 'RKAP45']);
});

test('numbers, booleans and the language are coerced and bounded', () => {
  const config = normalizeConfig({
    departures_poll_frequency: '5',
    max_departures: '9',
    language: 'de',
    api_key: '  key  ',
  });
  // Never under the floor of the open data: 30 s.
  assert.equal(config.departures_poll_frequency, 30);
  const interval = (value) =>
    normalizeConfig({ departures_poll_frequency: value }).departures_poll_frequency;
  assert.equal(interval('abc'), DEFAULT_CONFIG.departures_poll_frequency);
  assert.equal(interval(45), 45);
  assert.equal(interval(99999), 3600);
  assert.equal(config.max_departures, 5);
  assert.equal(config.language, 'en');
  assert.equal(config.api_key, 'key');
});

test('poll frequencies map onto the values the Gladys scheduler accepts', () => {
  assert.equal(gladysPollFrequency(30), 30_000);
  assert.equal(gladysPollFrequency(60), 60_000);
  assert.equal(gladysPollFrequency(300), 60_000);
});

test('the daily request estimate counts only what a key pays for', () => {
  // The Poznań feed is open: no key, no quota to count against.
  assert.equal(estimatedDailyRequests(normalizeConfig({ stops: '1, 2, 3' })), 0);
  assert.equal(estimatedDailyRequests(normalizeConfig({ api_key: 'k', stops: '1' })), 0);
});

test('the departures source: the open real-time feed, keyed or not', () => {
  assert.equal(departuresSource(normalizeConfig({ schedule_without_key: false })), 'realtime');
});

test('the suggestion counts are bounded, 0 turning them off', () => {
  const config = normalizeConfig({ nearby_stops: '0' });
  assert.equal(config.nearby_stops, 0);
  assert.equal(normalizeConfig({ nearby_stops: 99 }).nearby_stops, 8);
  assert.equal(normalizeConfig({ nearby_stops: 'x' }).nearby_stops, 3);
});
