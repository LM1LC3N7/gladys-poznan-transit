// -----------------------------------------------------------------------------
// Regenerate gtfs/stops.json and gtfs/routes.json from the operator's static
// GTFS (`npm run update-stops`).
//
// Why a table shipped with the image, when the timetable is read at run time
// (src/api/timetable.js): the stop search and the "near my home" suggestions
// work at once, before any archive was downloaded, and without any request.
//
// Stop ids and codes are stable across the operator's schedule changes; run
// this script before a release when the operator adds stops (a code missing
// from the table is reported to the user as unknown).
//
//   npm run update-stops                          the ordinary period and what follows
//   npm run update-stops 20261215_20261223.zip    these archives (one or several)
//
// No archive holds every pole: the ones of the holidays leave out the stops of
// the school lines, and a coming one already has the poles that open with it.
// The table merges the last ordinary period (a week or more) with every
// archive that starts after it, the coming ones included. Older archives are
// left out: a pole only they have is closed.
//
// No dependency: the archive is read with a minimal ZIP reader (central
// directory + raw inflate, both in node:zlib's reach) and a CSV parser that
// handles the quoted fields of GTFS.
// -----------------------------------------------------------------------------

import { writeFileSync, mkdirSync } from 'node:fs';
import { parseCsv, zipEntries } from '../src/api/gtfsZip.js';
import { addDays, localDay, parseList } from '../src/api/timetable.js';
import { NETWORK } from '../src/network.js';
import { USER_AGENT } from '../src/api/http.js';

// The archive readers, shared with the run time (src/api/gtfsZip.js).
export { parseCsv, zipEntries };

/**
 * The route label riders use: the short name without its leading zeros, else
 * the long name.
 * @param {Record<string, string>} route
 */
export function routeLabel(route) {
  const short = (route.route_short_name ?? '').replace(/^0+(?=.)/, '');
  return short || route.route_long_name || route.route_id;
}

/**
 * The stop table: one entry per stop code. `ids` lists the stop_ids of the
 * code, `query` the ids to ask Transitous: the same in Poznań, which has
 * neither stations nor platforms.
 *
 * @param {Record<string, string>[]} rows of stops.txt
 * @returns {[string, string, number, number, string[], string[]][]}
 *   [code, name, lat, lon, ids, query]
 */
export function buildStops(rows) {
  const byCode = new Map();
  for (const row of rows) {
    if (!row.stop_code) continue;
    byCode.set(row.stop_code, [...(byCode.get(row.stop_code) ?? []), row]);
  }
  return [...byCode]
    .map(([code, group]) => {
      const [main] = group;
      const ids = group.map((row) => row.stop_id);
      return [
        code,
        main.stop_name.trim(),
        Number(Number(main.stop_lat).toFixed(6)),
        Number(Number(main.stop_lon).toFixed(6)),
        ids,
        ids,
      ];
    })
    .sort((a, b) => a[0].localeCompare(b[0], 'en', { numeric: true }));
}

/**
 * The route table: route_id → label.
 * @param {Record<string, string>[]} rows routes.txt
 * @returns {Record<string, string>}
 */
export function buildRoutes(rows) {
  return Object.fromEntries(
    rows
      .map((route) => [route.route_id, routeLabel(route)])
      .sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })),
  );
}

/** @param {string} url */
async function download(url) {
  console.log(`Downloading ${url}…`);
  const response = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  return response;
}

/** An archive of this many days is an ordinary period, not a holiday. */
const ORDINARY_DAYS = 7;

/**
 * The archives the table merges, the one that starts last first: the last
 * ordinary period in progress or over, and every archive that starts after it.
 * @template {{ name: string }} T
 * @param {T[]} list see `parseList`
 * @param {Date} [now]
 * @returns {T[]}
 */
export function tableArchives(list, now = new Date()) {
  const { date: today } = localDay(now.getTime());
  const periods = list
    .map((item) => {
      const [start, end] = item.name.split(/[_.]/);
      return { item, start, end };
    })
    .sort((a, b) => b.start.localeCompare(a.start) || b.end.localeCompare(a.end));
  const ordinary = periods.find(
    ({ start, end }) => start <= today && end >= addDays(start, ORDINARY_DAYS - 1),
  );
  if (!ordinary) throw new Error('No ordinary period in the list');
  return periods.filter(({ start }) => start >= ordinary.start).map(({ item }) => item);
}

/**
 * One table out of the ones of several archives, the newest first: its name
 * and position win, and a pole numbered anew keeps every stop_id it had (the
 * directory of Transitous may still speak of the other one).
 * @param {ReturnType<typeof buildStops>[]} tables
 * @returns {ReturnType<typeof buildStops>}
 */
export function mergeStops(tables) {
  const byCode = new Map();
  for (const [code, name, lat, lon, ids] of tables.flat()) {
    const known = byCode.get(code);
    const merged = [...new Set([...(known?.[4] ?? []), ...ids])];
    byCode.set(
      code,
      known ? [...known.slice(0, 4), merged, merged] : [code, name, lat, lon, merged, merged],
    );
  }
  return [...byCode.values()].sort((a, b) => a[0].localeCompare(b[0], 'en', { numeric: true }));
}

/** The stops and the routes of an archive. @param {string} name */
async function readTables(name) {
  const response = await download(NETWORK.gtfs.archiveUrl(name));
  // An unknown name is answered 200, with another archive.
  if (!(response.headers.get('content-disposition') ?? '').includes(name)) {
    throw new Error(`${name} is not on the server`);
  }
  const entries = zipEntries(Buffer.from(await response.arrayBuffer()));
  const read = (file) => {
    const entry = entries.get(file);
    if (!entry) throw new Error(`${name}: ${file} missing from the archive`);
    return parseCsv(entry().toString('utf8'));
  };
  return { stops: buildStops(read('stops.txt')), routes: buildRoutes(read('routes.txt')) };
}

async function main() {
  const generated = new Date().toISOString().slice(0, 10);
  const { gtfs } = NETWORK;
  const list = parseList(await (await download(gtfs.listUrl)).text());
  const names = process.argv.slice(2);
  const unknown = names.filter((name) => !list.some((item) => item.name === name));
  if (unknown.length > 0) throw new Error(`Not in the list: ${unknown.join(', ')}`);
  const wanted =
    names.length > 0 ? list.filter(({ name }) => names.includes(name)) : tableArchives(list);
  wanted.sort((a, b) => b.name.localeCompare(a.name));
  const tables = [];
  for (const { name } of wanted) tables.push(await readTables(name));
  const stops = mergeStops(tables.map((table) => table.stops));
  const routes = Object.fromEntries(
    Object.entries(Object.assign({}, ...tables.map((table) => table.routes).reverse())).sort(
      ([a], [b]) => a.localeCompare(b, 'en', { numeric: true }),
    ),
  );
  // The date the terms ask for: the last publication among the archives read.
  const published = wanted
    .map(({ date }) => date.slice(0, 10))
    .sort()
    .at(-1);
  const head = {
    generated,
    published,
    source: gtfs.listUrl,
    archives: wanted.map(({ name }) => name),
    terms: gtfs.termsUrl,
  };

  mkdirSync('gtfs', { recursive: true });
  // One stop per line: the diff of a regeneration then reads stop by stop.
  writeFileSync(
    'gtfs/stops.json',
    `${JSON.stringify(head).slice(0, -1)},"stops":[\n` +
      stops.map((stop) => JSON.stringify(stop)).join(',\n') +
      '\n]}\n',
  );
  writeFileSync('gtfs/routes.json', `${JSON.stringify({ ...head, routes }, null, 1)}\n`);
  console.log(`${stops.length} stop codes, ${Object.keys(routes).length} routes written to gtfs/`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
