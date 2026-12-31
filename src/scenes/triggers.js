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
// Events are computed from the consecutive reads of the same device, in the
// poll path (see `pollDevice` in src/devices/index.js):
//   - nothing fires on the first read after a start: there is no transition
//     without a previous value, and a container restart must not announce
//     a tram that was already there;
//   - a value the feed did not send is not a transition either.
//
// The feed marks no trip as canceled: a canceled run counts down to 0 at its
// timetable time ("~") and nothing comes. So a scene waits, by default, for a
// vehicle tracked live; the timetable only counts for the scenes that ask for
// it (`tracking` field).
// -----------------------------------------------------------------------------

import { createLogger, GladysApiError } from '@gladysassistant/integration-sdk';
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

/**
 * Which departures a scene counts: the options of the `tracking` select of the
 * manifest. A trigger field cannot be a checkbox (the core refuses it), and the
 * core only compares for equality: a crossing is sent once per value it
 * answers to, and the field is required so that no scene matches both.
 */
export const TRACKING = { LIVE: 'live', ALL: 'all' };

/** How a time is known, for the messages a scene writes. */
export const TIMING_LABELS = {
  live: { en: 'tracked live', fr: 'suivi en direct' },
  scheduled: { en: 'scheduled, not tracked', fr: 'prévu, non suivi' },
};

/**
 * Whether a departure is tracked, for the scene variables: a yes/no a
 * condition compares, and the words a message shows.
 * @param {{ realtime: boolean } | undefined} departure
 * @param {string} language
 */
export function timingOf(departure, language) {
  if (!departure) return { realtime: null, timing: '' };
  const label = departure.realtime ? TIMING_LABELS.live : TIMING_LABELS.scheduled;
  return { realtime: departure.realtime, timing: label[language] };
}

/**
 * @typedef {{ above: Set<number>, tracked: boolean, fired: Set<string>, refused: Set<string>,
 *   seenAt: number }} FollowedRun
 *   `above`: the marks the run was seen above; `tracked`: a vehicle was seen on
 *   it; `fired`: the events already sent; `refused`: those of the last read that
 *   Gladys did not take; `seenAt` on the monotonic clock
 */
/** @type {Map<string, Map<string, FollowedRun>>} per blueprint key, then run. */
const followedRuns = new Map();

/** A run not listed for this long is over: longer than the longest delay shown. */
export const FORGET_RUN_MS = 3 * 60 * 60_000;

/**
 * Forget where the runs of one device stood: the next reading starts afresh (a
 * stop in a long outage, src/devices/outage.js). What was already sent is
 * remembered: the same bus is not announced twice.
 * @param {string} key the blueprint key
 */
export function forgetSceneReading(key) {
  for (const run of followedRuns.get(key)?.values() ?? []) {
    run.above.clear();
    run.refused.clear();
  }
}

/** Forget every run (configuration change, tests). */
export function clearSceneMemory() {
  followedRuns.clear();
}

/**
 * The marks the departures of a stop just crossed.
 *
 * A bus is followed by its run (`runId`: the route, the headsign and the
 * scheduled instant, src/api/realtime.js), so the next bus of the same route
 * taking the place of the one that just left is never mistaken for a crossing,
 * and a night bus written on two service days is one run. Every mark crossed
 * fires, not only the closest one: a stop read every five minutes can go from
 * 11 to 4 in one step, and a scene waiting for "10" is as entitled to run as
 * one waiting for "5". A run never seen above a mark does not fire it — it
 * appeared, it did not approach.
 *
 * A mark fires once per run: an estimate that goes 5, 6, 5 is one bus. A run
 * already under a mark when its vehicle is first tracked fires it then: late,
 * but the scene was told nothing before. Once a run was tracked, its timetable
 * time says nothing any more: a bus 40 minutes away whose tracking stops must
 * not read as 5 minutes away.
 *
 * A vehicle that has left fires nothing: seen 6 minutes away, then gone, it is
 * too late to say that it comes in 5.
 *
 * An event Gladys did not take is tried once more, by the next read, when it
 * is still the lowest mark of a vehicle that has not left.
 *
 * @param {Map<string, FollowedRun>} runs what is known of the runs, updated
 * @param {{ runId?: string, route: string, minutes: number, realtime: boolean,
 *   gone?: boolean }[]} departures
 * @param {number} [now] monotonic clock
 * @returns {{ departure: object, threshold: number, tracking: string, refused?: () => void }[]}
 *   `refused`: to call when Gladys did not take the event; absent on a second try
 */
export function departureCrossings(runs, departures, now = performance.now()) {
  // What Gladys refused after the previous read is tried again by this one only.
  const refused = new Map();
  for (const [id, run] of runs) {
    refused.set(id, run.refused);
    run.refused = new Set();
    if (now - run.seenAt > FORGET_RUN_MS) runs.delete(id);
  }
  const crossings = [];
  for (const departure of departures) {
    if (!departure.runId) continue;
    const run = runs.get(departure.runId) ?? {
      above: new Set(),
      tracked: false,
      fired: new Set(),
      refused: new Set(),
    };
    runs.set(departure.runId, run);
    run.seenAt = now;
    run.tracked ||= departure.realtime;
    if (run.tracked && !departure.realtime) continue;
    // The vehicle has left: too late for any mark.
    if (departure.gone) continue;
    const answersTo = departure.realtime ? [TRACKING.LIVE, TRACKING.ALL] : [TRACKING.ALL];
    const markOf = (tracking, threshold) => `${tracking}:${threshold}`;
    for (const threshold of DEPARTURE_THRESHOLDS) {
      if (departure.minutes > threshold) {
        run.above.add(threshold);
        continue;
      }
      if (!run.above.has(threshold)) continue;
      for (const tracking of answersTo) {
        const mark = markOf(tracking, threshold);
        if (run.fired.has(mark)) continue;
        run.fired.add(mark);
        crossings.push({ departure, threshold, tracking, refused: () => run.refused.add(mark) });
      }
    }
    for (const tracking of answersTo) {
      // "10 minutes" is not worth saying any more once "3 minutes" is true.
      const lowest = DEPARTURE_THRESHOLDS.find(
        (threshold) => departure.minutes <= threshold && run.fired.has(markOf(tracking, threshold)),
      );
      if (refused.get(departure.runId)?.has(markOf(tracking, lowest))) {
        crossings.push({ departure, threshold: lowest, tracking });
      }
    }
  }
  return crossings;
}

/** The connection was never made: the event did not leave. */
const NOT_CONNECTED = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * Whether Gladys certainly did not take an event: it answered with a refusal
 * (`GladysApiError`, every answer that is not a 2xx), or was never reached
 * ("fetch failed", its cause says why). An answer that does not come (the
 * `TimeoutError` of the SDK after 15 s, a connection cut) says nothing: the
 * scene may have run, and must not run twice.
 * @param {Error & { cause?: Error & { code?: string, syscall?: string, errors?: Error[] } }} err
 */
function wasNotTaken(err) {
  if (err instanceof GladysApiError) return true;
  // One error per address tried, when the name of Gladys has several.
  return [err?.cause, ...(err?.cause?.errors ?? [])].some(
    (cause) => NOT_CONNECTED.has(cause?.code) || cause?.syscall === 'connect',
  );
}

/**
 * The scene events a read produced, as `{ key, data, refused }`: `key` and `data`
 * ready for `publishSceneEvent`.
 *
 * The `stop` field is a `source: "devices"` select: the core compares the
 * external_id sent here with the device the author picked.
 *
 * @param {object} blueprint the blueprint that was read
 * @param {string} deviceExternalId
 * @param {string} name the name of the device, for the scene variables
 * @param {unknown} reading the reading that was just made
 * @param {string} language of the words given to the scene
 * @returns {{ key: string, data: Record<string, string | number | boolean | null>,
 *   refused?: () => void }[]}
 */
function sceneEventsOf(blueprint, deviceExternalId, name, reading, language) {
  if (blueprint.type !== STOP_TYPE) return [];
  if (!followedRuns.has(blueprint.key)) followedRuns.set(blueprint.key, new Map());
  return departureCrossings(followedRuns.get(blueprint.key), reading).map(
    ({ departure, threshold, tracking, refused }) => ({
      key: SCENE_TRIGGERS.DEPARTURE_APPROACHING,
      data: {
        stop: deviceExternalId,
        stop_name: name,
        route: departure.route,
        threshold: String(threshold),
        tracking,
        minutes: departure.minutes,
        ...timingOf(departure, language),
      },
      refused,
    }),
  );
}

/**
 * Remember a fresh reading of a device and fire the scene events it produced.
 *
 * @param {object} gladys
 * @param {object} blueprint
 * @param {string} name the name of the device, for the scene variables
 * @param {unknown} reading what `blueprint.onPoll` returned
 * @param {string} language of the words given to the scene
 */
export async function publishSceneEvents(gladys, blueprint, name, reading, language) {
  if (reading === undefined || reading === null) {
    return;
  }
  const events = sceneEventsOf(
    blueprint,
    blueprint.deviceExternalId(gladys),
    name,
    reading,
    language,
  );
  for (const { key, data, refused } of events) {
    try {
      await gladys.publishSceneEvent(key, data);
      logger.info(`Scene event ${key} fired for ${name}`);
    } catch (err) {
      if (wasNotTaken(err)) refused?.();
      logger.warn(`Scene event ${key} for ${name} could not be published: ${err.message}`);
    }
  }
}
