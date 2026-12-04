// RQ-2: invalid or missing configuration stops the process; messages never echo values.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ConfigError, loadConfig } from '../src/config/config.ts';

const SECRET = 'a-very-long-session-secret-value-0123456789';
const valid = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://factory:pw-should-not-leak@db:5432/factory',
  FACTORY_OWNER: 'octocat',
  ALLOWED_HOSTS: 'localhost:8080, 127.0.0.1:8080',
  ALLOWED_ORIGINS: 'http://localhost:8080',
  SESSION_SECRET: SECRET,
};

function problemsFor(env: Record<string, string | undefined>): string[] {
  try {
    loadConfig(env);
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    return err.problems;
  }
  return [];
}

describe('RQ-2: configuration', () => {
  test('valid environment loads', () => {
    const c = loadConfig(valid);
    assert.deepEqual(c.allowedHosts, ['localhost:8080', '127.0.0.1:8080']);
    assert.equal(c.owner, 'octocat');
    assert.equal(c.port, 8080);
  });

  test('empty environment lists every required variable', () => {
    const p = problemsFor({}).join('\n');
    for (const v of ['DATABASE_URL', 'FACTORY_OWNER', 'ALLOWED_HOSTS', 'ALLOWED_ORIGINS', 'SESSION_SECRET']) assert.match(p, new RegExp(v));
  });

  const invalid: [string, Record<string, string>][] = [
    ['short SESSION_SECRET', { SESSION_SECRET: 'short-secret-value' }],
    ['wildcard origin', { ALLOWED_ORIGINS: '*' }],
    ['null origin', { ALLOWED_ORIGINS: 'null' }],
    ['origin with a path', { ALLOWED_ORIGINS: 'http://localhost:8080/app' }],
    ['wildcard host', { ALLOWED_HOSTS: '*.example.com' }],
    ['invalid owner', { FACTORY_OWNER: 'not a login!' }],
    ['non-postgres URL', { DATABASE_URL: 'mysql://u:pw-should-not-leak@db/factory' }],
    ['URL without database', { DATABASE_URL: 'postgres://u:pw-should-not-leak@db' }],
    ['invalid port', { PORT: '70000' }],
    ['invalid NODE_ENV', { NODE_ENV: 'staging' }],
  ];
  for (const [name, override] of invalid) {
    test(`refuses ${name}`, () => {
      assert.throws(() => loadConfig({ ...valid, ...override }), ConfigError);
    });
  }

  test('error messages never contain the values', () => {
    const env = { ...valid, SESSION_SECRET: 'short-secret-value', DATABASE_URL: 'mysql://u:pw-should-not-leak@db/x' };
    try {
      loadConfig(env);
      assert.fail('expected ConfigError');
    } catch (err) {
      const msg = (err as Error).message;
      assert.doesNotMatch(msg, /short-secret-value|pw-should-not-leak/);
    }
  });
});
