// -----------------------------------------------------------------------------
// Which vehicle runs a trip that the feed announces for two of them.
//
// The second one may only take over further along the line. Seen on 2026-12-30
// (route 811): a bus runs the first half; another one, announced on the trip
// from its start, waits for it at the 20th stop, then goes on alone. All that
// time the feed gives the parked one a place on the line that jumps (0, 1, 17, 0,
// 17) and a delay that grows by a minute a minute: at the stops the first bus has
// served, it reads as a tracked bus that never comes.
//
// One read cannot tell it from a bus held at that place. What gives it away is
// the other one, which goes from stop to stop while it stands still. So the
// reads are followed, vehicle by vehicle: the one that was outrun is left out
// while the other is there. When the other leaves the trip, it may take over: it
// counts from the stop the other had reached, and in full once it goes on.
//
// A vehicle alone on its trip is never left out, nor one that waits while
// nobody else runs the trip: a late departure stays on the board.
// -----------------------------------------------------------------------------

/**
 * How much the delay of a vehicle changes at most between two reads, in
 * seconds, when it drives. More than that, it was matched with another part of
 * the line without going there: no move.
 */
export const MAX_DELAY_CHANGE_SECONDS = 5 * 60;

/**
 * A vehicle not announced for this long is forgotten: it may run the same trip
 * again the day after, under the same trip_id.
 */
export const FORGET_VEHICLE_MS = 60 * 60_000;

/**
 * How long a vehicle still standing is expected to take over a trip, from the
 * first read without the other one. Seen: it went on within two minutes.
 */
export const TAKE_OVER_MS = 10 * 60_000;

/**
 * @typedef {{ sequence?: number, delay?: number, since: number, seenAt: number,
 *   moves: number[], outrunAt: number | null, aloneAt: number | null }} FollowedVehicle
 *   `since`: first seen, or last seen going back; `moves`: when it last went on
 *   along the line, twice at most, the last one first; `outrunAt`: when another
 *   vehicle of the trip was found to run it instead; `aloneAt`: when that one was
 *   first missing. All on the monotonic clock.
 */

/**
 * The trips of a read without the vehicles that do not run them. To call once
 * per read, in order.
 *
 * Outrun: another vehicle of the trip went on twice since this one last did
 * (once could be a parked one matched with the next stop). Over when it went on
 * twice itself.
 *
 * @template {{ tripId: string, startDate?: string, vehicleId?: string,
 *   updates: { stopSequence?: number, delay?: number }[] }} T
 * @param {Map<string, Map<string, FollowedVehicle>>} followed what is known of
 *   the vehicles, by trip, updated
 * @param {T[]} trips
 * @param {number} now monotonic clock
 * @returns {(T & { takesOver?: boolean })[]} `takesOver`: it runs the trip from the
 *   place that another vehicle had reached, never from the first stop
 */
export function runningVehicles(followed, trips, now) {
  for (const [key, vehicles] of followed) {
    for (const [id, { seenAt }] of vehicles) {
      if (now - seenAt > FORGET_VEHICLE_MS) vehicles.delete(id);
    }
    if (vehicles.size === 0) followed.delete(key);
  }
  const keyOf = ({ tripId, startDate }) => `${startDate ?? ''} ${tripId}`;
  for (const trip of trips) {
    if (!trip.vehicleId) continue;
    const key = keyOf(trip);
    if (!followed.has(key)) followed.set(key, new Map());
    follow(followed.get(key), trip, now);
  }
  for (const vehicles of followed.values()) compare([...vehicles.values()], now);
  return trips.flatMap((trip) => {
    const vehicles = followed.get(keyOf(trip));
    const vehicle = vehicles?.get(trip.vehicleId);
    if (!vehicle || vehicle.outrunAt === null) return [trip];
    const runners = [...vehicles.values()].filter(({ outrunAt }) => outrunAt === null);
    const alone = runners.every(({ seenAt }) => seenAt < now);
    vehicle.aloneAt = alone ? (vehicle.aloneAt ?? now) : null;
    if (!alone || now - vehicle.aloneAt > TAKE_OVER_MS) return [];
    // The stops before the place the other one had reached are served.
    const reached = runners.map(({ sequence }) => sequence);
    const updates = trip.updates.map((update) => ({
      ...update,
      stopSequence: Math.max(update.stopSequence, ...reached),
    }));
    return [{ ...trip, updates, takesOver: true }];
  });
}

/**
 * One more read of a vehicle: whether it went on since the one before. One that
 * goes back starts afresh: matched with one stop then the other, a parked one
 * does not add up steps.
 */
function follow(vehicles, { vehicleId, updates }, now) {
  const { stopSequence: sequence, delay } = updates.at(-1) ?? {};
  const before = vehicles.get(vehicleId);
  const wentOn =
    sequence > before?.sequence && Math.abs(delay - before.delay) <= MAX_DELAY_CHANGE_SECONDS;
  const known = sequence < before?.sequence ? undefined : before;
  const moves = known?.moves ?? [];
  vehicles.set(vehicleId, {
    sequence,
    delay,
    since: known?.since ?? now,
    seenAt: now,
    moves: wentOn ? [now, ...moves].slice(0, 2) : moves,
    outrunAt: before?.outrunAt ?? null,
    aloneAt: before?.aloneAt ?? null,
  });
}

/** Which vehicles of a trip are outrun, after a read. */
function compare(vehicles, now) {
  for (const vehicle of vehicles) {
    const { moves, since, outrunAt } = vehicle;
    if (outrunAt !== null) {
      if (moves[1] > outrunAt) vehicle.outrunAt = null;
    } else if (vehicles.some((other) => other.moves[1] > (moves[0] ?? since))) {
      vehicle.outrunAt = now;
    }
  }
}
