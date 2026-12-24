// -----------------------------------------------------------------------------
// Scene triggers (manifest `scene_triggers`, Gladys >= 5.1.0).
//
// A device feature is a state, and Gladys already knows how to start a scene
// on a state. A scene trigger is the other thing: an event, something that
// HAPPENED between two reads — the bus crossed the "5 minutes away" mark. The core
// matches the event against the filters the scene author configured, and it
// only does equality and membership: every threshold is decided here, and
// travels as a plain value the scene can compare for equality.
//
// Events are computed from two consecutive reads of the same device, in the
// poll path (see `pollDevice` in src/devices/index.js):
//   - nothing fires on the first read after a start: there is no transition
//     without a previous value, and a container restart must not announce
//     a tram that was already there;
//   - a value the feed did not send is not a transition either.
//
// A failed publication only costs the event: the poll has already published
// its states.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import { DEVICE_TYPE as STOP_TYPE } from '../devices/stop.js';

const logger = createLogger({ name: 'scenes' });

/** Keys of the `scene_triggers` declared in the manifest. Never rename one. */
export const SCENE_TRIGGERS = {
  DEPARTURE_APPROACHING: 'departure_approaching',
};

/**
 * The "minutes before the departure" marks a scene can wait for. They are the
 * options of the `threshold` select of the manifest: test/manifest.test.js
 * keeps both lists identical.
 */
export const DEPARTURE_THRESHOLDS = [1, 2, 3, 5, 10, 15];

/** @type {Map<string, unknown>} previous reading, per blueprint key. */
const previousReadings = new Map();

/**
 * Forget the previous reading of one device: the next one starts afresh
 * (a device in outage, src/devices/outage.js).
 * @param {string} key the blueprint key
 */
export function forgetSceneReading(key) {
  previousReadings.delete(key);
}

/** Forget every previous reading (configuration change, tests). */
export function clearSceneMemory() {
  previousReadings.clear();
}

/**
 * The thresholds each bus of a stop crossed between two reads.
 *
 * The timetable identifies the trip: a bus is followed by its trip_id, so the next bus of the same route taking
 * the place of the one that just left is never mistaken for a crossing. Every
 * mark crossed fires, not only the closest one: a stop read every five minutes
 * can go from 11 to 4 in one step, and a scene waiting for "10" is as entitled
 * to run as one waiting for "5". A trip absent from the previous read is not
 * followed yet — it appeared, it did not approach.
 *
 * @param {{ tripId?: string, route: string, minutes: number }[]} previous
 * @param {{ tripId?: string, route: string, minutes: number }[]} current
 * @returns {{ departure: object, threshold: number }[]}
 */
export function departureCrossings(previous, current) {
  const before = new Map(
    previous.filter((departure) => departure.tripId).map((d) => [d.tripId, d.minutes]),
  );
  const crossings = [];
  for (const departure of current) {
    const was = departure.tripId ? before.get(departure.tripId) : undefined;
    if (was === undefined) continue;
    for (const threshold of DEPARTURE_THRESHOLDS) {
      if (was > threshold && departure.minutes <= threshold) {
        crossings.push({ departure, threshold });
      }
    }
  }
  return crossings;
}

/**
 * The scene events a read produced, as `{ key, data }` ready for
 * `publishSceneEvent`.
 *
 * The `stop` field is a `source: "devices"` select: the core compares the
 * external_id sent here with the device the author picked.
 *
 * @param {object} blueprint the blueprint that was read
 * @param {string} deviceExternalId
 * @param {string} name the name of the device, for the scene variables
 * @param {unknown} previous the reading before this one
 * @param {unknown} current the reading that was just made
 * @returns {{ key: string, data: Record<string, string | number | boolean | null> }[]}
 */
export function sceneEventsBetween(blueprint, deviceExternalId, name, previous, current) {
  if (blueprint.type !== STOP_TYPE) return [];
  return departureCrossings(previous, current).map(({ departure, threshold }) => ({
    key: SCENE_TRIGGERS.DEPARTURE_APPROACHING,
    data: {
      stop: deviceExternalId,
      stop_name: name,
      route: departure.route,
      threshold: String(threshold),
      minutes: departure.minutes,
    },
  }));
}

/**
 * Remember a fresh reading of a device and fire the scene events it produced.
 *
 * @param {object} gladys
 * @param {object} blueprint
 * @param {string} name the name of the device, for the scene variables
 * @param {unknown} reading what `blueprint.onPoll` returned
 */
export async function publishSceneEvents(gladys, blueprint, name, reading) {
  if (reading === undefined || reading === null) {
    return;
  }
  const previous = previousReadings.get(blueprint.key);
  previousReadings.set(blueprint.key, reading);
  if (previous === undefined) {
    return;
  }

  const events = sceneEventsBetween(
    blueprint,
    blueprint.deviceExternalId(gladys),
    name,
    previous,
    reading,
  );
  for (const { key, data } of events) {
    try {
      await gladys.publishSceneEvent(key, data);
      logger.info(`Scene event ${key} fired for ${name}`);
    } catch (err) {
      logger.warn(`Scene event ${key} for ${name} could not be published: ${err.message}`);
    }
  }
}
