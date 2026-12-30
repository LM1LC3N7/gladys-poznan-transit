// -----------------------------------------------------------------------------
// Two vehicles announced on one trip: which one runs it (src/api/vehicles.js).
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FORGET_VEHICLE_MS,
  MAX_DELAY_CHANGE_SECONDS,
  runningVehicles,
  TAKE_OVER_MS,
} from '../src/api/vehicles.js';

const MINUTE = 60_000;

/**
 * One read a minute: `read({ bus: [sequence, delay], ... })` gives the names of
 * the vehicles left on the trip, and `read.places` where they are said to be;
 * `read.skip(minutes)` lets the time go by.
 */
function follower() {
  const followed = new Map();
  let now = 0;
  const read = (places, trip = {}) => {
    now += MINUTE;
    const trips = Object.entries(places).map(([vehicleId, [stopSequence, delay]]) => ({
      tripId: 'T',
      vehicleId,
      updates: [{ stopSequence, delay }],
      ...trip,
    }));
    const left = runningVehicles(followed, trips, now);
    read.places = left.map(({ updates }) => updates[0].stopSequence);
    return left.map(({ vehicleId }) => vehicleId);
  };
  read.skip = (minutes) => (now += minutes * MINUTE);
  read.followed = followed;
  return read;
}

test('a parked vehicle is left out once the other has gone on twice, wherever it is matched', () => {
  // After route 811 on 2026-12-30.
  const read = follower();
  assert.deepEqual(read({ parked: [0, -60], bus: [0, -60] }), ['parked', 'bus']);
  assert.deepEqual(read({ parked: [0, 0], bus: [0, 0] }), ['parked', 'bus']);
  assert.deepEqual(read({ parked: [0, 60], bus: [1, 20] }), ['parked', 'bus'], 'once: not yet');
  assert.deepEqual(read({ parked: [0, 120], bus: [2, 30] }), ['bus']);
  // The next stop: one step alone is not a run.
  assert.deepEqual(read({ parked: [1, 180], bus: [3, 40] }), ['bus']);
  assert.deepEqual(read({ parked: [1, 240], bus: [3, 90] }), ['bus']);
  // Then far ahead, then back at the start.
  assert.deepEqual(read({ parked: [17, -340], bus: [4, 60] }), ['bus']);
  assert.deepEqual(read({ parked: [17, -280], bus: [6, 60] }), ['bus']);
  assert.deepEqual(read({ parked: [0, 480], bus: [7, 60] }), ['bus']);
  assert.deepEqual(read.places, [7]);
});

test('a vehicle that waits further along the line takes over when the other leaves', () => {
  const start = () => {
    const read = follower();
    for (const place of [17, 18, 19]) read({ parked: [17, 0], bus: [place, 0] });
    assert.deepEqual(read({ parked: [17, 60], bus: [20, 0] }), ['bus']);
    return read;
  };
  // At once, but only from the place that the other had reached.
  let read = start();
  assert.deepEqual(read({ parked: [17, 120] }), ['parked']);
  assert.deepEqual(read.places, [20]);
  assert.deepEqual(read({ parked: [20, 60] }), ['parked']);
  assert.deepEqual(read({ parked: [21, 60] }), ['parked']);
  assert.deepEqual(read({ parked: [23, 60] }), ['parked']);
  assert.deepEqual(read.places, [23]);
  // Matched back at the start: it still takes over from there.
  read = start();
  read({ parked: [0, 1300] });
  assert.deepEqual(read.places, [20]);
  // It never leaves: ten minutes, no more, and never at the stops served.
  read = start();
  const minutes = TAKE_OVER_MS / MINUTE;
  for (let i = 0; i <= minutes; i += 1) assert.deepEqual(read({ parked: [17, 0] }), ['parked']);
  for (let i = 0; i < 40; i += 1) assert.deepEqual(read({ parked: [17, 0] }), []);
  // It leaves after that: back once it went on twice.
  assert.deepEqual(read({ parked: [18, 60] }), []);
  assert.deepEqual(read({ parked: [19, 60] }), ['parked']);
  // The other one came back in between: the ten minutes start again.
  read = start();
  for (let i = 0; i < minutes; i += 1) read({ parked: [17, 0] });
  assert.deepEqual(read({ parked: [17, 0], bus: [20, 60] }), ['bus']);
  read.skip(minutes);
  assert.deepEqual(read({ parked: [17, 0] }), ['parked']);
  // The other one is still there, standing: the same.
  read = start();
  assert.deepEqual(read({ parked: [18, 60], bus: [20, 60] }), ['bus']);
  assert.deepEqual(read({ parked: [21, 60], bus: [20, 120] }), ['parked']);
});

test('a vehicle matched elsewhere on the line did not go there', () => {
  const start = () => {
    const read = follower();
    read({ parked: [0, 0], bus: [0, 0] });
    return read;
  };
  // Two jumps say nothing against the bus that waits.
  let read = start();
  read({ parked: [9, -600], bus: [0, 60] });
  assert.deepEqual(read({ parked: [20, -1200], bus: [0, 120] }), ['parked', 'bus']);
  // Nor do steps back and forth between two stops.
  read = start();
  for (const place of [1, 0, 1, 0, 1, 1]) {
    assert.deepEqual(read({ parked: [place, 60], bus: [0, 60] }), ['parked', 'bus']);
  }
  // Going back is no reason to be left out for what the other did before.
  read = follower();
  for (const place of [3, 4, 5]) read({ parked: [place, 0], bus: [place, 0] });
  assert.deepEqual(read({ parked: [6, 0], bus: [4, 0] }), ['parked', 'bus']);
  assert.deepEqual(read({ parked: [7, 0], bus: [5, 0] }), ['parked', 'bus']);
  // The bound: a delay that moves by five minutes is a drive, more is a jump.
  for (const [change, left] of [
    [MAX_DELAY_CHANGE_SECONDS, ['bus']],
    [MAX_DELAY_CHANGE_SECONDS + 1, ['parked', 'bus']],
  ]) {
    read = start();
    read({ parked: [0, 60], bus: [1, change] });
    assert.deepEqual(read({ parked: [0, 120], bus: [2, 0] }), left, `${change} s`);
  }
  // Nor does one that goes back, or whose place or delay is not told.
  for (const places of [
    [5, 4, 3],
    [undefined, undefined, undefined],
  ]) {
    read = follower();
    for (const place of places) {
      assert.deepEqual(read({ parked: [place, 0], bus: [2, 0] }), ['parked', 'bus']);
    }
  }
  read = follower();
  for (const place of [1, 2, 3]) {
    assert.deepEqual(read({ parked: [place, undefined], bus: [0, 0] }), ['parked', 'bus']);
  }
});

test('a late departure stays: alone, with another one waiting, or with one matched further', () => {
  let read = follower();
  for (let delay = 0; delay <= 3600; delay += 60)
    assert.deepEqual(read({ bus: [0, delay] }), ['bus']);
  read = follower();
  for (let delay = 0; delay <= 900; delay += 60) {
    assert.deepEqual(read({ parked: [0, delay], bus: [0, delay] }), ['parked', 'bus']);
  }
  // The parked one at the next stop, then further: the bus still waits.
  assert.deepEqual(read({ parked: [1, 960], bus: [0, 960] }), ['parked', 'bus']);
  assert.deepEqual(read({ parked: [17, -300], bus: [0, 1020] }), ['parked', 'bus']);
  // It leaves at last.
  assert.deepEqual(read({ parked: [17, -240], bus: [1, 1050] }), ['parked', 'bus']);
  assert.deepEqual(read({ parked: [17, -180], bus: [2, 1050] }), ['bus']);
});

test('a vehicle that takes over from another is never left out', () => {
  // The first one breaks down at 8. The second one is new on the trip.
  let read = follower();
  for (const place of [6, 7, 8]) assert.deepEqual(read({ first: [place, 60] }), ['first']);
  assert.deepEqual(read({ first: [8, 120], second: [3, 900] }), ['first', 'second']);
  assert.deepEqual(read({ first: [8, 180], second: [4, 900] }), ['first', 'second']);
  assert.deepEqual(read({ first: [8, 240], second: [5, 900] }), ['second']);
  // The same with the first one gone from the feed.
  read = follower();
  for (const place of [6, 7, 8]) read({ first: [place, 60] });
  for (const place of [3, 3, 4, 5]) assert.deepEqual(read({ second: [place, 900] }), ['second']);
  // One left out comes back once it goes on: twice, not once.
  read = follower();
  for (const place of [0, 1, 2]) read({ first: [place, 0], second: [0, 0] });
  assert.deepEqual(read({ first: [2, 60], second: [1, 60] }), ['first']);
  assert.deepEqual(read({ first: [2, 120], second: [2, 60] }), ['second']);
  // Two that both run it both stay, even when one waits a minute at a stop.
  read = follower();
  for (const [first, second] of [
    [4, 3],
    [5, 3],
    [6, 4],
    [7, 5],
    [7, 6],
    [8, 7],
  ]) {
    assert.deepEqual(read({ first: [first, 40], second: [second, 110] }), ['first', 'second']);
  }
});

test('the vehicles of another trip, or of another day, say nothing of this one', () => {
  const read = follower();
  for (const place of [0, 1, 2]) read({ bus: [place, 0] });
  for (const other of [{ tripId: 'U' }, { startDate: '20261231' }]) {
    assert.deepEqual(read({ parked: [0, 0] }, other), ['parked']);
    for (const place of [3, 4, 5]) read({ bus: [place, 0] });
    assert.deepEqual(read({ parked: [0, 0] }, other), ['parked']);
    assert.deepEqual(read.places, [0]);
  }
});

test('a vehicle not announced for an hour is forgotten, not before', () => {
  // The stops that the other one served, then nothing of it.
  for (const [minutes, place] of [
    [FORGET_VEHICLE_MS / MINUTE, 2],
    [FORGET_VEHICLE_MS / MINUTE + 1, 0],
  ]) {
    const read = follower();
    for (const stop of [0, 1, 2]) read({ bus: [stop, 0], late: [0, 0] });
    read.skip(minutes - 1);
    read({ late: [0, 0] });
    assert.deepEqual(read.places, [place], `${minutes} min`);
  }
  // Nothing is kept of a trip that nobody runs any more.
  const read = follower();
  read({ bus: [0, 0] });
  read.skip(FORGET_VEHICLE_MS / MINUTE);
  read({});
  assert.equal(read.followed.size, 0);
});

test('a vehicle that does not name itself is kept', () => {
  const followed = new Map();
  const trips = (place) => [
    { tripId: 'T', updates: [{ stopSequence: 0, delay: 0 }] },
    { tripId: 'T', vehicleId: 'bus', updates: [{ stopSequence: place, delay: 0 }] },
    { tripId: 'T', vehicleId: 'silent', updates: [] },
  ];
  for (const place of [0, 1, 2]) {
    const left = runningVehicles(followed, trips(place), place * MINUTE);
    assert.deepEqual(
      left.map(({ vehicleId }) => vehicleId),
      place < 2 ? [undefined, 'bus', 'silent'] : [undefined, 'bus'],
    );
  }
});
