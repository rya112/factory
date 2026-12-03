// RQ-9: in test mode, only temporary factory_test_* databases are accepted, before connecting.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createPool } from '../src/db/pool.ts';
import { assertDatabaseAllowed, TestBarrierError } from '../src/db/test-barrier.ts';

describe('RQ-9: test barrier', () => {
  test('test mode refuses a real database name', () => {
    assert.throws(() => assertDatabaseAllowed('postgres://u:p@db/factory', 'test'), TestBarrierError);
    assert.throws(() => assertDatabaseAllowed('postgres://u:p@db/factory_test', 'test'), TestBarrierError);
    assert.throws(() => assertDatabaseAllowed('postgres://u:p@db/postgres', 'test'), TestBarrierError);
  });

  test('test mode accepts factory_test_*', () => {
    assert.doesNotThrow(() => assertDatabaseAllowed('postgres://u:p@db/factory_test_ab12', 'test'));
  });

  test('outside test mode the barrier does not apply', () => {
    assert.doesNotThrow(() => assertDatabaseAllowed('postgres://u:p@db/factory', 'production'));
  });

  test('createPool applies the barrier before opening any connection', () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    try {
      // Unreachable host: if the barrier did not run first, this would try to connect.
      assert.throws(() => createPool('postgres://u:p@unreachable.invalid:1/factory'), TestBarrierError);
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});
