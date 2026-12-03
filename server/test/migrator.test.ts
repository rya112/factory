// RQ-8: explicit migrations, idempotent, drift detected, app refuses pending migrations.
// Runs against a temporary database (skipped locally without TEST_ADMIN_DATABASE_URL).

import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { assertSchemaCurrent, loadMigrations, MIGRATIONS_DIR, MigrationError, migrate, migrationStatus } from '../src/db/migrator.ts';
import { createTestDb, skipWithoutDb } from './support/test-db.ts';

function copyMigrations(): string {
  const dir = mkdtempSync(join(tmpdir(), 'factory-mig-'));
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
  return dir;
}

describe('RQ-8: migrations (files)', () => {
  test('migrations load in order with checksums', () => {
    const all = loadMigrations();
    assert.ok(all.length >= 1);
    assert.equal(all[0]?.file, '0001_init.sql');
    assert.match(all[0]?.checksum ?? '', /^[0-9a-f]{64}$/);
  });

  test('invalid file names and duplicate numbers are refused', () => {
    const dir = copyMigrations();
    writeFileSync(join(dir, 'bad-name.sql'), 'SELECT 1;');
    assert.throws(() => loadMigrations(dir), MigrationError);
    rmSync(join(dir, 'bad-name.sql'));
    writeFileSync(join(dir, '0001_again.sql'), 'SELECT 1;');
    assert.throws(() => loadMigrations(dir), MigrationError);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('RQ-8: migrations (database)', { skip: skipWithoutDb }, () => {
  test('empty database: everything pending, app refuses to start', async () => {
    const db = await createTestDb({ migrate: false });
    try {
      assert.equal((await migrationStatus(db.pool)).pending.length, loadMigrations().length);
      await assert.rejects(assertSchemaCurrent(db.pool), /pending migrations/);
    } finally {
      await db.drop();
    }
  });

  test('migrate applies in order, then is a no-op; schema is current', async () => {
    const db = await createTestDb({ migrate: false });
    try {
      assert.deepEqual(
        await migrate(db.pool),
        loadMigrations().map((m) => m.file),
      );
      assert.deepEqual(await migrate(db.pool), []);
      await assertSchemaCurrent(db.pool);
    } finally {
      await db.drop();
    }
  });

  test('a new migration is pending until migrate runs', async () => {
    const db = await createTestDb();
    const dir = copyMigrations();
    try {
      writeFileSync(join(dir, '9999_extra.sql'), 'CREATE TABLE extra_test (id int);');
      await assert.rejects(assertSchemaCurrent(db.pool, dir), /9999_extra\.sql/);
      assert.deepEqual(await migrate(db.pool, dir), ['9999_extra.sql']);
      await assertSchemaCurrent(db.pool, dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await db.drop();
    }
  });

  test('an applied migration changed on disk is refused (checksum)', async () => {
    const db = await createTestDb();
    const dir = copyMigrations();
    try {
      writeFileSync(join(dir, '0001_init.sql'), '-- edited\nSELECT 1;');
      await assert.rejects(assertSchemaCurrent(db.pool, dir), /changed on disk/);
      await assert.rejects(migrate(db.pool, dir), /changed on disk/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await db.drop();
    }
  });

  test('a failing migration is rolled back and not recorded', async () => {
    const db = await createTestDb();
    const dir = copyMigrations();
    try {
      writeFileSync(join(dir, '9998_broken.sql'), 'CREATE TABLE half_done (id int);\nSELECT * FROM does_not_exist;');
      await assert.rejects(migrate(db.pool, dir), /9998_broken\.sql failed/);
      const t = await db.pool.query("SELECT to_regclass('half_done') AS t");
      assert.equal(t.rows[0].t, null);
      assert.equal((await migrationStatus(db.pool, dir)).pending.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await db.drop();
    }
  });
});
