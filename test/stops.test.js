// -----------------------------------------------------------------------------
// The stop table (gtfs/) and the script that generates it.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import {
  fold,
  normalizeRoute,
  routeLabel,
  searchStops,
  stopByCode,
  stopListDate,
  stopsNear,
} from '../src/api/stops.js';
import {
  buildRoutes,
  buildStops,
  mergeStops,
  parseCsv,
  tableArchives,
  routeLabel as gtfsRouteLabel,
  zipEntries,
} from '../scripts/update-stops.mjs';
import { NETWORK } from '../src/network.js';

test('a stop code gives its name, its position and its stop_id', () => {
  // The code of the pole is not the stop_id of the timetable.
  const stop = stopByCode('RKAP71');
  assert.equal(stop.name, 'Rondo Kaponiera');
  assert.deepEqual(stop.ids, ['1769']);
  assert.deepEqual(stop.query, ['1769']);
  assert.ok(Math.abs(stop.lat - 52.4084) < 0.001 && Math.abs(stop.lon - 16.9125) < 0.001);
  assert.deepEqual(stopByCode('POGL42').ids, ['1714']);
  // However it was typed.
  assert.equal(stopByCode(' rkap71 '), stop);
  // A short code is unknown, and so is a stop_id.
  assert.equal(stopByCode('RKAP7'), null);
  assert.equal(stopByCode('1769'), null);
  assert.equal(stopByCode('XXXX99'), null);
});

test('the shipped table: a code per pole, and the lines of the day and of the night', () => {
  const read = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
  const { stops } = read('gtfs/stops.json');
  assert.ok(stops.length > 3000, `${stops.length} stop codes`);
  for (const [code, name, lat, lon, ids] of stops) {
    // Letters (a few with a space, "CZ I01"), then the number of the pole; one
    // place has a single pole without a number.
    assert.match(code, /^[\p{Lu} \d]{2,8}$/u);
    assert.ok(name.length > 0 && ids.length > 0, code);
    assert.ok(lat > 51.9 && lat < 53 && lon > 16 && lon < 17.8, `${code}: ${lat}, ${lon}`);
  }
  assert.equal(new Set(stops.map(([code]) => code)).size, stops.length);
  // A pole of the January archive only, one of the ordinary period only.
  for (const code of ['JANT01', 'RCKA91', 'WILC44', 'RKAP71']) assert.ok(stopByCode(code), code);
  const { routes } = read('gtfs/routes.json');
  // A tram, a bus, a night bus, a replacement tram.
  for (const route of ['5', '171', '219', 'T7']) assert.equal(routes[route], route);
  assert.ok(Object.keys(routes).length > 200);
});

test('route ids become the labels riders use', () => {
  assert.equal(routeLabel('5'), '5');
  assert.equal(routeLabel('T7'), 'T7');
  // A line newer than the shipped table shows its route_id, which is the
  // number riders read; never a sentence.
  assert.equal(routeLabel('999'), '999');
  assert.equal(routeLabel('Ż9'), 'Ż9');
  assert.equal(routeLabel('two words'), null);
  assert.equal(routeLabel('9'.repeat(16)), '9'.repeat(16));
  assert.equal(routeLabel('9'.repeat(17)), null);
  assert.equal(routeLabel(''), null);
  assert.equal(routeLabel(undefined), null);
  assert.equal(normalizeRoute(' 0130 '), '130');
  assert.equal(normalizeRoute('0'), '0');
  assert.equal(normalizeRoute('t7'), 'T7');
});

test('the stops near a point come closest first, within the radius', () => {
  const near = stopsNear({ lat: 52.408408, lon: 16.912495 }, 150);
  assert.ok(near.length > 1);
  assert.ok(near.every((stop) => stop.distance <= 150));
  assert.deepEqual(
    near.map((stop) => stop.distance),
    [...near.map((stop) => stop.distance)].sort((a, b) => a - b),
  );
  assert.equal(near[0].code, 'RKAP71');
  assert.equal(near[0].distance, 0);
});

test('the search matches every word of the query, or the code itself', () => {
  // The poles of a name share it, not their code; accents are optional.
  const codes = searchStops('poznan glowny', { limit: 30 }).map((stop) => stop.code);
  assert.ok(codes.includes('POGL01') && codes.includes('POGL42'), codes.join());
  assert.ok(searchStops('kaponiera rondo').every((stop) => stop.name === 'Rondo Kaponiera'));
  assert.equal(searchStops('rondo kaponiera').length, 8);
  // "ł" has no decomposition: folded by hand.
  assert.ok(searchStops('wielkopolski pl').length > 0);
  assert.equal(fold('Główny ŁÓDŹ'), 'glowny lodz');
  assert.equal(searchStops('rkap71')[0].code, 'RKAP71');
  assert.deepEqual(searchStops('   '), []);
});

test('the table merges the last ordinary period and every archive after it', () => {
  const list = [
    // Older than the last ordinary period: its poles that are gone are closed.
    '20261201_20261218.zip',
    // The holidays leave the school lines out.
    '20261223_20261224.zip',
    '20261215_20261223.zip',
    '20261221_20261222.zip',
    // Not started yet: its new poles are already in.
    '20270101_20270228.zip',
  ].map((name) => ({ name }));
  const names = (now) => tableArchives(list, new Date(now)).map(({ name }) => name.slice(0, 8));
  assert.deepEqual(names('2026-12-30T12:00:00Z'), ['20270101', '20261223', '20261221', '20261215']);
  assert.deepEqual(names('2027-01-02T12:00:00Z'), ['20270101']);
  assert.throws(() => names('2026-11-30T12:00:00Z'), /No ordinary period/);
});

test('a merged stop keeps the newest name and every id it had', () => {
  const newest = [
    ['REMO01', 'Rezerwat Meteoryt Morasko', 52.4, 16.8, ['4694'], ['4694']],
    ['JANT01', 'Jantar', 52.3, 16.9, ['4687'], ['4687']],
  ];
  const older = [
    ['REMO01', 'Rezerwat Morasko', 52.5, 16.9, ['1632'], ['1632']],
    ['WILC44', 'Wilczak', 52.42, 16.94, ['3806'], ['3806']],
  ];
  assert.deepEqual(mergeStops([newest, older]), [
    newest[1],
    ['REMO01', 'Rezerwat Meteoryt Morasko', 52.4, 16.8, ['4694', '1632'], ['4694', '1632']],
    older[1],
  ]);
});

test('the CSV parser handles quotes, commas in fields and a byte order mark', () => {
  const rows = parseCsv('﻿stop_id,stop_name\r\n1,"Main St, ""North"""\n2,Plain\n').map((row) => ({
    ...row,
  }));
  assert.deepEqual(rows, [
    { stop_id: '1', stop_name: 'Main St, "North"' },
    { stop_id: '2', stop_name: 'Plain' },
  ]);
});

test('the stop table: one entry per code, with every stop_id behind it', () => {
  const rows = parseCsv(
    [
      'stop_id,stop_code,stop_name,stop_lat,stop_lon,zone_id',
      '1769,RKAP71,"Rondo Kaponiera",52.4084081,16.912495,A',
      '3282,RKAP45,"Rondo Kaponiera",52.407673,16.913015,A',
      '9001,RKAP45,"Rondo Kaponiera",52.4,16.9,A',
      '7,,"No code",52,16,A',
    ].join('\n'),
  );
  assert.deepEqual(buildStops(rows), [
    ['RKAP45', 'Rondo Kaponiera', 52.407673, 16.913015, ['3282', '9001'], ['3282', '9001']],
    ['RKAP71', 'Rondo Kaponiera', 52.408408, 16.912495, ['1769'], ['1769']],
  ]);
  assert.equal(gtfsRouteLabel({ route_id: '1', route_short_name: '099' }), '99');
  assert.equal(
    gtfsRouteLabel({ route_id: '2', route_short_name: '', route_long_name: 'Airport' }),
    'Airport',
  );
  assert.deepEqual(
    buildRoutes([
      { route_id: 'T7', route_short_name: 'T7' },
      { route_id: '5', route_short_name: '5' },
    ]),
    { 5: '5', T7: 'T7' },
  );
});

test('the ZIP reader finds a deflated file in an archive', () => {
  const name = Buffer.from('stops.txt');
  const content = Buffer.from('stop_id\n1\n');
  const data = deflateRawSync(content);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  const centralOffset = local.length + name.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  const zip = Buffer.concat([local, name, data, central, name, end]);
  const entries = zipEntries(zip);
  assert.equal(entries.get('stops.txt')().toString(), 'stop_id\n1\n');
  assert.throws(() => zipEntries(Buffer.alloc(40)), /Not a ZIP/);
});

test('the terms and the attribution travel with the data and every text', () => {
  const url = NETWORK.gtfs.termsUrl;
  assert.equal(url, 'https://www.ztm.poznan.pl/otwarte-dane/dla-deweloperow/');
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  for (const path of ['README.md', 'docs/en.md', 'docs/fr.md', 'THIRD_PARTY_NOTICES.md']) {
    const text = read(path);
    assert.ok(text.includes(url), `${path} lacks the URL of the terms`);
    // The source, and the fact that the data were processed.
    assert.match(text, /Source ?: ZTM Poznań/, `${path} lacks the attribution`);
  }
  for (const path of ['gtfs/stops.json', 'gtfs/routes.json']) {
    const table = JSON.parse(read(path));
    assert.equal(table.terms, url, `${path} lacks the terms field`);
    for (const field of ['generated', 'published']) {
      assert.match(table[field], /^\d{4}-\d\d-\d\d$/, `${path} lacks its ${field} date`);
    }
    assert.ok(table.archives.length > 1, `${path}: several archives`);
  }
  assert.equal(stopListDate(), JSON.parse(read('gtfs/stops.json')).published);
  assert.ok(read('scripts/update-stops.mjs').includes('gtfs.termsUrl'));
});
