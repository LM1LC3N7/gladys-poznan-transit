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
//   npm run update-stops                          the longest period in progress
//   npm run update-stops 20261215_20261223.zip    this archive
//
// The archives of the holidays leave out the stops of the school and night
// lines: a table is generated from an ordinary period, the longest one of the
// list that started less than a month ago.
//
// No dependency: the archive is read with a minimal ZIP reader (central
// directory + raw inflate, both in node:zlib's reach) and a CSV parser that
// handles the quoted fields of GTFS.
// -----------------------------------------------------------------------------

import { writeFileSync, mkdirSync } from 'node:fs';
import { parseCsv, zipEntries } from '../src/api/gtfsZip.js';
import { parseList } from '../src/api/timetable.js';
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

/**
 * The archive of an ordinary period: the longest one in progress, or which
 * started within the last 30 days.
 * @param {{ name: string }[]} list see `parseList`
 * @param {Date} [now]
 */
export function ordinaryArchive(list, now = new Date()) {
  const day = (time) => new Date(time).toISOString().slice(0, 10).replaceAll('-', '');
  const today = day(now.getTime());
  const oldest = day(now.getTime() - 30 * 86_400_000);
  const length = ({ name }) => {
    const at = (date) => Date.UTC(date.slice(0, 4), date.slice(4, 6) - 1, date.slice(6, 8));
    const [from, to] = name.split(/[_.]/);
    return at(to) - at(from);
  };
  const candidates = list.filter(
    ({ name }) => name.slice(0, 8) >= oldest && name.slice(0, 8) <= today,
  );
  if (candidates.length === 0) throw new Error('No recent archive in the list');
  return candidates.reduce((best, item) => (length(item) > length(best) ? item : best)).name;
}

async function main() {
  const generated = new Date().toISOString().slice(0, 10);
  const { gtfs } = NETWORK;
  const wanted =
    process.argv[2] ?? ordinaryArchive(parseList(await (await download(gtfs.listUrl)).text()));
  const source = gtfs.archiveUrl(wanted);
  const response = await download(source);
  // An unknown name is answered 200, with another archive.
  if (!(response.headers.get('content-disposition') ?? '').includes(wanted)) {
    throw new Error(`${wanted} is not on the server`);
  }
  const entries = zipEntries(Buffer.from(await response.arrayBuffer()));
  const read = (name) => {
    const entry = entries.get(name);
    if (!entry) throw new Error(`${wanted}: ${name} missing from the archive`);
    return parseCsv(entry().toString('utf8'));
  };
  const stops = buildStops(read('stops.txt'));
  const routes = buildRoutes(read('routes.txt'));

  mkdirSync('gtfs', { recursive: true });
  // One stop per line: the diff of a regeneration then reads stop by stop.
  writeFileSync(
    'gtfs/stops.json',
    `{"generated":"${generated}","source":${JSON.stringify(source)},"terms":${JSON.stringify(NETWORK.gtfs.termsUrl)},"stops":[\n` +
      stops.map((stop) => JSON.stringify(stop)).join(',\n') +
      '\n]}\n',
  );
  writeFileSync(
    'gtfs/routes.json',
    `${JSON.stringify({ generated, source, terms: NETWORK.gtfs.termsUrl, routes }, null, 1)}\n`,
  );
  console.log(`${stops.length} stop codes, ${Object.keys(routes).length} routes written to gtfs/`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
