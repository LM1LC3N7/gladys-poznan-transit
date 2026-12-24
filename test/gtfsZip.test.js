// The bounds of the archive reader: the archive comes from the network, and a
// broken or hostile one is refused, never read out of bounds nor inflated
// without end.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readCsvColumns, zipEntries, ZipError } from '../src/api/gtfsZip.js';
import { makeZip } from './helpers/zip.js';

const refusal = (pattern) => (err) => {
  assert.ok(err instanceof ZipError, `${err.name}: ${err.message}`);
  assert.match(err.message, pattern);
  return true;
};

const BOUNDS = { maxInflatedBytes: 1000, maxRows: 10 };

/** The `id` column of a file of an archive. */
async function ids(zip, bounds = {}) {
  const rows = [];
  await readCsvColumns(zip, 'a.txt', ['id'], (row) => rows.push(row.id), { ...BOUNDS, ...bounds });
  return rows;
}

test('offsets out of bounds are refused, never read', () => {
  const zip = makeZip({ 'a.txt': 'id\n1\n' });
  // The central directory points past the end.
  const lying = Buffer.from(zip);
  lying.writeUInt32LE(zip.length + 100, zip.length - 6);
  assert.throws(() => zipEntries(lying), refusal(/out of bounds/));
  // A file past the end, found when it is read.
  const far = Buffer.from(zip);
  const central = far.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  far.writeUInt32LE(0x7fffffff, central + 42);
  assert.throws(() => zipEntries(far).get('a.txt')(), refusal(/out of bounds/));
});

test('a file read whole is bounded, deflated or stored', () => {
  for (const deflate of [true, false]) {
    const read = (size) =>
      zipEntries(makeZip({ 'a.txt': '0'.repeat(size) }, { deflate }), {
        maxInflatedBytes: 1000,
      }).get('a.txt')();
    assert.equal(read(1000).length, 1000);
    assert.throws(() => read(1001), refusal(/^a\.txt: /));
  }
});

test('a file read by columns is bounded in bytes, deflated or stored', async () => {
  for (const deflate of [true, false]) {
    const file = (size) => makeZip({ 'a.txt': 'id\n'.padEnd(size, 'x') }, { deflate });
    assert.equal((await ids(file(1000))).length, 1);
    await assert.rejects(ids(file(1001)), refusal(/over 1000 bytes once inflated/));
  }
});

test('a file read by columns is bounded in rows, and stops there', async () => {
  const file = (rows) => makeZip({ 'a.txt': `id\n${'1\n'.repeat(rows)}` });
  assert.equal((await ids(file(10))).length, 10);
  await assert.rejects(ids(file(11)), refusal(/more than 10 rows/));
  await assert.rejects(ids(makeZip({ 'b.txt': 'id\n' })), refusal(/missing from the archive/));
});
