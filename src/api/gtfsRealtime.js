// -----------------------------------------------------------------------------
// Minimal GTFS-Realtime decoder: the TripUpdates of the network.
//
// The operator publishes its real-time delays as a GTFS-Realtime feed, a
// Protocol Buffers message. This module walks the wire format itself: unknown
// fields are skipped by length, without being decoded, and the integration
// stays free of any runtime dependency besides the Gladys SDK.
//
// Only the fields the integration reads are known here (field numbers from the
// official gtfs-realtime.proto, which is stable: fields are only ever added):
//
//   FeedMessage    header = 1, entity = 2
//   FeedHeader     timestamp = 3
//   FeedEntity     is_deleted = 2, trip_update = 3
//   TripUpdate     trip = 1, stop_time_update = 2
//   TripDescriptor trip_id = 1, start_date = 3, schedule_relationship = 4,
//                  route_id = 5
//   StopTimeUpdate stop_sequence = 1, arrival = 2, departure = 3,
//                  schedule_relationship = 5
//   StopTimeEvent  delay = 1
//
// Poznań sends no stop_id and no time (2026-12): a stop_sequence and a delay,
// matched with the timetable by src/api/realtime.js.
//
// Unknown fields — extensions included — are skipped, as protobuf requires.
// -----------------------------------------------------------------------------

/** TripDescriptor.ScheduleRelationship values the integration acts upon. */
export const TRIP_SCHEDULE_RELATIONSHIP = { SCHEDULED: 0, ADDED: 1, UNSCHEDULED: 2, CANCELED: 3 };

/** StopTimeUpdate.ScheduleRelationship values the integration acts upon. */
export const STOP_SCHEDULE_RELATIONSHIP = { SCHEDULED: 0, SKIPPED: 1, NO_DATA: 2 };

const WIRE = { VARINT: 0, FIXED64: 1, LENGTH_DELIMITED: 2, FIXED32: 5 };

/** Thrown when the payload is not a well-formed protobuf message. */
export class GtfsRealtimeDecodeError extends Error {
  constructor(message) {
    super(`Malformed GTFS-Realtime feed: ${message}`);
    this.name = 'GtfsRealtimeDecodeError';
  }
}

/**
 * A cursor over one protobuf message (a slice of the feed buffer). Reading a
 * nested message only creates a new cursor over the same buffer: no copy.
 */
class Reader {
  /**
   * @param {Uint8Array} buffer
   * @param {number} start
   * @param {number} end
   */
  constructor(buffer, start = 0, end = buffer.length) {
    this.buffer = buffer;
    this.pos = start;
    this.end = end;
  }

  done() {
    return this.pos >= this.end;
  }

  /**
   * A varint, as a Number. The values of this feed (POSIX times, sequences,
   * enums, small delays) all fit in 2^53; a negative int32 (a tram running
   * early) is encoded on ten bytes as a 64-bit two's complement, and is the one
   * case that needs BigInt to come back signed — see `readSignedVarint`.
   */
  readVarint() {
    let result = 0;
    let multiplier = 1;
    for (let i = 0; i < 10; i += 1) {
      if (this.pos >= this.end) {
        throw new GtfsRealtimeDecodeError('truncated varint');
      }
      const byte = this.buffer[this.pos];
      this.pos += 1;
      result += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) {
        return result;
      }
      multiplier *= 128;
    }
    throw new GtfsRealtimeDecodeError('varint longer than 10 bytes');
  }

  /** A varint read as a signed 64-bit integer (protobuf int32 / int64). */
  readSignedVarint() {
    const start = this.pos;
    const unsigned = this.readVarint();
    if (unsigned <= Number.MAX_SAFE_INTEGER) {
      return unsigned;
    }
    // Re-read the bytes exactly: the Number accumulation above has lost the
    // low bits of a value this large.
    let value = 0n;
    let shift = 0n;
    for (let pos = start; pos < this.pos; pos += 1) {
      value |= BigInt(this.buffer[pos] & 0x7f) << shift;
      shift += 7n;
    }
    return Number(BigInt.asIntN(64, value));
  }

  /** The bounds of a length-delimited field, which the cursor then skips. */
  readLengthDelimited() {
    const length = this.readVarint();
    const start = this.pos;
    const end = start + length;
    if (end > this.end) {
      throw new GtfsRealtimeDecodeError('length-delimited field past the end of its message');
    }
    this.pos = end;
    return { start, end };
  }

  readString() {
    const { start, end } = this.readLengthDelimited();
    return textDecoder.decode(this.buffer.subarray(start, end));
  }

  readMessage() {
    const { start, end } = this.readLengthDelimited();
    return new Reader(this.buffer, start, end);
  }

  /** The next field tag: `{ field, wire }`. */
  readTag() {
    const tag = this.readVarint();
    return { field: Math.floor(tag / 8), wire: tag % 8 };
  }

  /** Skip the value of a field the decoder does not read. */
  skip(wire) {
    switch (wire) {
      case WIRE.VARINT:
        this.readVarint();
        return;
      case WIRE.FIXED64:
        this.advance(8);
        return;
      case WIRE.LENGTH_DELIMITED:
        this.readLengthDelimited();
        return;
      case WIRE.FIXED32:
        this.advance(4);
        return;
      default:
        // Groups (3, 4) are long deprecated and absent from gtfs-realtime.proto.
        throw new GtfsRealtimeDecodeError(`unsupported wire type ${wire}`);
    }
  }

  advance(bytes) {
    if (this.pos + bytes > this.end) {
      throw new GtfsRealtimeDecodeError('fixed-size field past the end of its message');
    }
    this.pos += bytes;
  }
}

const textDecoder = new TextDecoder('utf-8');

/**
 * Iterate over the fields of a message, handing each tag to `onField`, which
 * reads the value itself or returns false to have it skipped.
 *
 * @param {Reader} reader
 * @param {(field: number, wire: number) => boolean | void} onField
 */
function forEachField(reader, onField) {
  while (!reader.done()) {
    const { field, wire } = reader.readTag();
    if (onField(field, wire) === false) {
      reader.skip(wire);
    }
  }
}

/** The delay of a StopTimeEvent, in seconds, or undefined. */
function readDelay(reader) {
  let delay;
  forEachField(reader, (field, wire) => {
    if (field !== 1 || wire !== WIRE.VARINT) return false;
    delay = reader.readSignedVarint();
    return true;
  });
  return delay;
}

/** StopTimeUpdate -> its sequence, its delay (the departure first), its relationship. */
function readStopTimeUpdate(reader) {
  const update = { relationship: STOP_SCHEDULE_RELATIONSHIP.SCHEDULED };
  let arrival;
  let departure;
  forEachField(reader, (field, wire) => {
    if (field === 1 && wire === WIRE.VARINT) {
      update.stopSequence = reader.readVarint();
    } else if (field === 2 && wire === WIRE.LENGTH_DELIMITED) {
      arrival = readDelay(reader.readMessage());
    } else if (field === 3 && wire === WIRE.LENGTH_DELIMITED) {
      departure = readDelay(reader.readMessage());
    } else if (field === 5 && wire === WIRE.VARINT) {
      update.relationship = reader.readVarint();
    } else {
      return false;
    }
    return true;
  });
  return { ...update, delay: departure ?? arrival };
}

/** TripDescriptor -> the fields that name a trip of the timetable. */
function readTripDescriptor(reader) {
  const trip = { relationship: TRIP_SCHEDULE_RELATIONSHIP.SCHEDULED };
  forEachField(reader, (field, wire) => {
    if (field === 1 && wire === WIRE.LENGTH_DELIMITED) {
      trip.tripId = reader.readString();
    } else if (field === 3 && wire === WIRE.LENGTH_DELIMITED) {
      trip.startDate = reader.readString();
    } else if (field === 4 && wire === WIRE.VARINT) {
      trip.relationship = reader.readVarint();
    } else if (field === 5 && wire === WIRE.LENGTH_DELIMITED) {
      trip.routeId = reader.readString();
    } else {
      return false;
    }
    return true;
  });
  return trip;
}

/** VehicleDescriptor -> its id, or undefined. */
function readVehicleId(reader) {
  let id;
  forEachField(reader, (field, wire) => {
    if (field !== 1 || wire !== WIRE.LENGTH_DELIMITED) return false;
    id = reader.readString();
    return true;
  });
  return id;
}

/**
 * One TripUpdate: its trip, its vehicle and its updates (protobuf does not
 * order fields, the descriptors may come after them).
 */
function readTripUpdate(reader) {
  let trip = { relationship: TRIP_SCHEDULE_RELATIONSHIP.SCHEDULED };
  let vehicleId;
  const updates = [];
  forEachField(reader, (field, wire) => {
    if (field === 1 && wire === WIRE.LENGTH_DELIMITED) {
      trip = readTripDescriptor(reader.readMessage());
    } else if (field === 2 && wire === WIRE.LENGTH_DELIMITED) {
      updates.push(readStopTimeUpdate(reader.readMessage()));
    } else if (field === 3 && wire === WIRE.LENGTH_DELIMITED) {
      vehicleId = readVehicleId(reader.readMessage());
    } else {
      return false;
    }
    return true;
  });
  return { ...trip, ...(vehicleId && { vehicleId }), updates };
}

/** FeedEntity -> its trip update, or null. */
function readEntity(reader) {
  let deleted = false;
  let tripUpdate = null;
  forEachField(reader, (field, wire) => {
    if (field === 2 && wire === WIRE.VARINT) {
      deleted = reader.readVarint() === 1;
    } else if (field === 3 && wire === WIRE.LENGTH_DELIMITED) {
      tripUpdate = readTripUpdate(reader.readMessage());
    } else {
      return false;
    }
    return true;
  });
  return deleted ? null : tripUpdate;
}

/**
 * Decode a TripUpdates feed: every trip that names itself, with its updates.
 *
 * @param {Uint8Array} buffer the raw protobuf payload
 * @returns {{ timestamp: number | undefined, trips: {
 *   tripId: string, routeId: string | undefined, startDate: string | undefined,
 *   relationship: number, vehicleId?: string, updates: {
 *     stopSequence: number | undefined, delay: number | undefined,
 *     relationship: number }[] }[] }}
 *   the feed timestamp (POSIX seconds) and the trips
 */
export function decodeTripUpdates(buffer) {
  const reader = new Reader(buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer));
  let timestamp;
  const trips = [];
  forEachField(reader, (field, wire) => {
    if (field === 1 && wire === WIRE.LENGTH_DELIMITED) {
      const header = reader.readMessage();
      forEachField(header, (headerField, headerWire) => {
        if (headerField !== 3 || headerWire !== WIRE.VARINT) return false;
        timestamp = header.readVarint();
        return true;
      });
    } else if (field === 2 && wire === WIRE.LENGTH_DELIMITED) {
      const trip = readEntity(reader.readMessage());
      if (trip?.tripId) trips.push(trip);
    } else {
      return false;
    }
    return true;
  });
  return { timestamp, trips };
}
