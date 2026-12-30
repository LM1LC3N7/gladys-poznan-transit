// -----------------------------------------------------------------------------
// The hand-written GTFS-Realtime decoder (src/api/gtfsRealtime.js).
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeTripUpdates,
  GtfsRealtimeDecodeError,
  STOP_SCHEDULE_RELATIONSHIP,
  TRIP_SCHEDULE_RELATIONSHIP,
} from '../src/api/gtfsRealtime.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';

const NOW = 1_760_100_000;

test('decodes the header time, and each trip with the delay of its updates', () => {
  const feed = encodeFeed({
    timestamp: NOW,
    entities: [
      {
        id: 'a',
        tripUpdate: {
          trip: { tripId: '1_5756094^Y+', routeId: '5', directionId: 1, startDate: '20261010' },
          vehicleId: '436',
          stopTimeUpdates: [
            { stopSequence: 3, stopId: '1769', arrival: { time: NOW + 300, delay: 60 } },
            { stopSequence: 4, arrival: { delay: 90 }, departure: { delay: 120 } },
          ],
        },
      },
      {
        id: 'b',
        tripUpdate: {
          trip: { tripId: '1_2^Y+' },
          stopTimeUpdates: [{ stopSequence: 0, arrival: { delay: 0 } }],
        },
      },
    ],
  });

  const SCHEDULED = STOP_SCHEDULE_RELATIONSHIP.SCHEDULED;
  assert.deepEqual(decodeTripUpdates(feed), {
    timestamp: NOW,
    trips: [
      {
        tripId: '1_5756094^Y+',
        routeId: '5',
        startDate: '20261010',
        relationship: TRIP_SCHEDULE_RELATIONSHIP.SCHEDULED,
        vehicleId: '436',
        updates: [
          { stopSequence: 3, delay: 60, relationship: SCHEDULED },
          // The departure is what a rider waits for: its delay wins.
          { stopSequence: 4, delay: 120, relationship: SCHEDULED },
        ],
      },
      {
        tripId: '1_2^Y+',
        relationship: TRIP_SCHEDULE_RELATIONSHIP.SCHEDULED,
        // A sequence and a delay of 0 are values, not missing fields.
        updates: [{ stopSequence: 0, delay: 0, relationship: SCHEDULED }],
      },
    ],
  });
});

test('reads a negative delay (a bus running early) as a negative number', () => {
  const feed = encodeFeed({
    entities: [
      {
        tripUpdate: {
          trip: { tripId: 'T1' },
          stopTimeUpdates: [{ stopSequence: 7, arrival: { delay: -45 } }],
        },
      },
    ],
  });
  assert.equal(decodeTripUpdates(feed).trips[0].updates[0].delay, -45);
});

test('an update with a time and no delay carries no delay', () => {
  const feed = encodeFeed({
    entities: [
      {
        tripUpdate: {
          trip: { tripId: 'T1' },
          stopTimeUpdates: [{ stopSequence: 7, arrival: { time: NOW } }],
        },
      },
    ],
  });
  assert.equal(decodeTripUpdates(feed).trips[0].updates[0].delay, undefined);
});

test('pairs the trip with its updates when the trip comes last on the wire', () => {
  const feed = encodeFeed({
    entities: [
      {
        tripLast: true,
        tripUpdate: {
          trip: { tripId: 'T9', routeId: '219', scheduleRelationship: 3 },
          vehicleId: '8054',
          stopTimeUpdates: [{ stopSequence: 2, arrival: { delay: 30 } }],
        },
      },
    ],
  });
  const [trip] = decodeTripUpdates(feed).trips;
  assert.equal(trip.tripId, 'T9');
  assert.equal(trip.relationship, TRIP_SCHEDULE_RELATIONSHIP.CANCELED);
  assert.equal(trip.vehicleId, '8054');
  assert.equal(trip.updates.length, 1);
});

test('skips the fields it does not read, the deleted entities and the unnamed trips', () => {
  const feed = encodeFeed({
    entities: [
      { id: 'vehicle-only', vehicle: { timestamp: NOW } },
      {
        id: 'deleted',
        isDeleted: true,
        tripUpdate: { trip: { tripId: 'gone' }, stopTimeUpdates: [{ stopSequence: 1 }] },
      },
      { id: 'unnamed', tripUpdate: { trip: {}, stopTimeUpdates: [{ stopSequence: 1 }] } },
      {
        id: 'kept',
        vehicle: { timestamp: NOW },
        tripUpdate: {
          trip: { tripId: 'T2' },
          stopTimeUpdates: [{ stopSequence: 1, scheduleRelationship: 1 }],
        },
      },
    ],
  });
  const { trips } = decodeTripUpdates(feed);
  assert.deepEqual(
    trips.map(({ tripId }) => tripId),
    ['T2'],
  );
  assert.equal(trips[0].updates[0].relationship, STOP_SCHEDULE_RELATIONSHIP.SKIPPED);
});

test('a night feed without any trip still gives its header time', () => {
  assert.deepEqual(decodeTripUpdates(encodeFeed({ timestamp: NOW })), {
    timestamp: NOW,
    trips: [],
  });
});

test('a truncated payload is reported as a malformed feed', () => {
  const feed = encodeFeed({
    timestamp: NOW,
    entities: [{ tripUpdate: { trip: { tripId: 'T1' }, stopTimeUpdates: [{ stopSequence: 1 }] } }],
  });
  assert.throws(
    () => decodeTripUpdates(feed.subarray(0, feed.length - 3)),
    GtfsRealtimeDecodeError,
  );
  // An HTML error page served with a 200 is not a feed either.
  assert.throws(
    () => decodeTripUpdates(new TextEncoder().encode('<html>Maintenance</html>')),
    GtfsRealtimeDecodeError,
  );
});

test('decodes a network-sized feed', () => {
  // 3,000 trips: more than Poznań runs at once (512 entities at 8:00).
  const entities = Array.from({ length: 3000 }, (_, trip) => ({
    id: `e${trip}`,
    tripUpdate: {
      trip: { tripId: `T${trip}`, routeId: String(trip % 200) },
      stopTimeUpdates: [{ stopSequence: trip % 40, arrival: { delay: trip % 600 } }],
    },
  }));
  const { trips } = decodeTripUpdates(encodeFeed({ timestamp: NOW, entities }));
  assert.equal(trips.length, 3000);
  assert.deepEqual(trips[2999].updates[0], { stopSequence: 39, delay: 599, relationship: 0 });
});
