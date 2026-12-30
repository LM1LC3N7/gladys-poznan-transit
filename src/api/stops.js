// -----------------------------------------------------------------------------
// The stop table of the network: every stop code riders know, with its name,
// its position and the GTFS stop_ids behind it (gtfs/stops.json), and the
// route labels (gtfs/routes.json). Both are generated from the operator's
// static GTFS by `npm run update-stops` (see scripts/update-stops.mjs for why
// the table ships with the image).
//
// It answers, without any request:
//   - which stops are near this house          (stopsNear);
//   - which stops match "Rondo Kaponiera"       (searchStops);
//   - which stop is behind the code on the sign  (stopByCode);
//   - what route a route_id of a feed is         (routeLabel).
// -----------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { NETWORK } from '../network.js';

const DATA_DIR = new URL('../../gtfs/', import.meta.url);

/**
 * @typedef {{ code: string, name: string, lat: number, lon: number,
 *   ids: string[], query: string[] }} Stop
 */

/** @type {{ published: string, stops: Stop[], byCode: Map<string, Stop> } | null} */
let table = null;
/** @type {Record<string, string> | null} */
let routes = null;

/** The stop table, read on first use (250 KB of JSON: not at import time). */
function loadStops() {
  if (!table) {
    const raw = JSON.parse(readFileSync(new URL('stops.json', DATA_DIR), 'utf8'));
    const stops = raw.stops.map(([code, name, lat, lon, ids, query]) => ({
      code,
      name,
      lat,
      lon,
      ids,
      query,
    }));
    table = {
      published: raw.published,
      stops,
      byCode: new Map(stops.map((stop) => [stop.code, stop])),
    };
  }
  return table;
}

function loadRoutes() {
  if (!routes) {
    routes = JSON.parse(readFileSync(new URL('routes.json', DATA_DIR), 'utf8')).routes;
  }
  return routes;
}

/** The publication date of the shipped stop list ("2026-12-30"). */
export function stopListDate() {
  return loadStops().published;
}

/**
 * The stop behind a code, or null when the table does not know it (a typo, or
 * a stop opened after the table was generated). "rkap71" is RKAP71.
 * @param {string} code
 * @returns {Stop | null}
 */
export function stopByCode(code) {
  const { byCode } = loadStops();
  const value = String(code).trim().toUpperCase();
  const found = byCode.get(value);
  if (found) return found;
  // A code typed without its leading zeros (a network with `stopCodeDigits`; Poznań has none).
  const digits = NETWORK.stopCodeDigits;
  if (digits && /^\d+$/.test(value) && value.length < digits) {
    return byCode.get(value.padStart(digits, '0')) ?? null;
  }
  return null;
}

/** The longest route_id read as its own label: a line number, not a sentence. */
const MAX_OWN_LABEL = 16;

/**
 * The label of a route_id, or null when nothing names it: the one shipped in
 * gtfs/routes.json, else the route_id itself, which in Poznań is the number
 * riders read: a line newer than the shipped table shows its number, never
 * nothing.
 * @param {string | undefined} routeId
 */
export function routeLabel(routeId) {
  if (routeId === undefined || routeId === null) return null;
  const id = String(routeId).trim();
  const known = loadRoutes()[id];
  if (known) return known;
  return id && id.length <= MAX_OWN_LABEL && /^[\p{L}\p{N}._-]+$/u.test(id) ? id : null;
}

/**
 * A route as a filter compares it: upper case, without the leading zeros
 * some operators publish ("099" is the 99).
 * @param {string} route
 */
export function normalizeRoute(route) {
  return String(route ?? '')
    .trim()
    .replace(/^0+(?=.)/, '')
    .toUpperCase();
}

/**
 * Distance in meters between two points (haversine): enough precision to sort
 * the stops of a neighborhood.
 */
export function distanceMeters(a, b) {
  const toRad = (degrees) => (degrees * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return Math.round(6_371_000 * 2 * Math.asin(Math.sqrt(h)));
}

/**
 * The stops within `radiusMeters` of a point, closest first.
 * @param {{ lat: number, lon: number }} point
 * @param {number} radiusMeters
 * @returns {(Stop & { distance: number })[]}
 */
export function stopsNear(point, radiusMeters) {
  // A cheap box first: a degree of latitude is 111 km everywhere.
  const dLat = radiusMeters / 111_320;
  const dLon = radiusMeters / (111_320 * Math.cos((point.lat * Math.PI) / 180));
  return loadStops()
    .stops.filter(
      (stop) => Math.abs(stop.lat - point.lat) <= dLat && Math.abs(stop.lon - point.lon) <= dLon,
    )
    .map((stop) => ({ ...stop, distance: distanceMeters(point, stop) }))
    .filter((stop) => stop.distance <= radiusMeters)
    .sort((a, b) => a.distance - b.distance);
}

/**
 * Lower case, without accents nor punctuation: "Dworzec Główny" matches
 * "dworzec glowny". The Polish "ł" has no decomposition: it is folded by hand.
 */
export function fold(text) {
  return String(text)
    .replace(/[łŁ]/g, (letter) => (letter === 'ł' ? 'l' : 'L'))
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[^\p{Letter}\p{Number}]+/gu, ' ')
    .toLowerCase()
    .trim();
}

/**
 * The stops whose name holds every word of the query, or whose code is the
 * query: "rondo kaponiera", "RKAP71", "kaponiera rondo".
 * @param {string} query
 * @param {{ limit?: number }} [options]
 * @returns {Stop[]}
 */
export function searchStops(query, { limit = 8 } = {}) {
  const words = fold(query).split(' ').filter(Boolean);
  if (words.length === 0) return [];
  const exact = stopByCode(query);
  const folded = words.join(' ');
  // The best answers first: the stop named exactly so
  // ("Rondo Kaponiera"), then the names that start with the query, then the others.
  const rank = (stop) => {
    const name = fold(stop.name);
    if (name === folded) return 0;
    return name.startsWith(folded) ? 1 : 2;
  };
  const matches = loadStops()
    .stops.filter((stop) => {
      if (stop === exact) return false;
      const name = ` ${fold(stop.name)} `;
      return words.every((word) => name.includes(` ${word}`));
    })
    .map((stop) => ({ stop, rank: rank(stop) }))
    .sort((a, b) => a.rank - b.rank || a.stop.name.localeCompare(b.stop.name, 'pl'))
    .map(({ stop }) => stop);
  return [...(exact ? [exact] : []), ...matches].slice(0, limit);
}
