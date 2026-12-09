// Plan 003, RQ-1, RQ-2: GitHub App configuration is optional, validated, and never echoes the key.

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, test } from 'node:test';
import { ConfigError } from '../../src/config/config.ts';
import { DEFAULT_CHECKOUT_DIR, DEFAULT_CHECKOUT_MAX_MB, DEFAULT_POLL_SECONDS, loadGitHubConfig } from '../../src/github/config.ts';
import { testKeys } from './support/fake-github.ts';

const pem = testKeys().privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const files: Record<string, string> = { '/run/key.pem': pem, '/run/not-a-key.pem': 'hello', '/run/ec.pem': '' };
files['/run/ec.pem'] = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const read = (p: string) => {
  const v = files[p];
  if (v === undefined) throw new Error(`ENOENT ${p}`);
  return v;
};

describe('plan 003 RQ-1: GitHub App configuration', () => {
  test('absent: sync disabled, nothing fails', () => {
    const c = loadGitHubConfig({}, read);
    assert.equal(c.app, undefined);
    assert.equal(c.pollSeconds, DEFAULT_POLL_SECONDS);
    assert.deepEqual(c.checkout, { dir: DEFAULT_CHECKOUT_DIR, maxBytes: DEFAULT_CHECKOUT_MAX_MB * 1024 * 1024 });
  });

  test('plan 004 RQ-6: checkout directory and size limit', () => {
    const c = loadGitHubConfig({ GITHUB_CHECKOUT_DIR: '/data/checkouts', GITHUB_CHECKOUT_MAX_MB: '50' }, read);
    assert.deepEqual(c.checkout, { dir: '/data/checkouts', maxBytes: 50 * 1024 * 1024 });
  });

  test('valid id and key file', () => {
    const c = loadGitHubConfig({ GITHUB_APP_ID: '12345', GITHUB_APP_PRIVATE_KEY_FILE: '/run/key.pem', GITHUB_POLL_SECONDS: '300' }, read);
    assert.equal(c.app?.appId, '12345');
    assert.equal(c.app?.privateKey.asymmetricKeyType, 'rsa');
    assert.equal(c.pollSeconds, 300);
  });

  const invalid: [string, Record<string, string>][] = [
    ['id without key file', { GITHUB_APP_ID: '12345' }],
    ['key file without id', { GITHUB_APP_PRIVATE_KEY_FILE: '/run/key.pem' }],
    ['non-numeric id', { GITHUB_APP_ID: 'my-app', GITHUB_APP_PRIVATE_KEY_FILE: '/run/key.pem' }],
    ['missing file', { GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY_FILE: '/run/missing.pem' }],
    ['file is not a key', { GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY_FILE: '/run/not-a-key.pem' }],
    ['EC key instead of RSA', { GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY_FILE: '/run/ec.pem' }],
    ['poll interval too short', { GITHUB_POLL_SECONDS: '5' }],
    ['relative checkout directory', { GITHUB_CHECKOUT_DIR: 'checkouts' }],
    ['checkout limit not a number', { GITHUB_CHECKOUT_MAX_MB: 'lots' }],
    ['checkout limit too small', { GITHUB_CHECKOUT_MAX_MB: '1' }],
  ];
  for (const [name, env] of invalid) {
    test(`refused: ${name}`, () => {
      assert.throws(
        () => loadGitHubConfig(env, read),
        (e: Error) => e instanceof ConfigError && !e.message.includes('PRIVATE KEY') && !e.message.includes(pem.slice(40, 80)),
      );
    });
  }

  test('the PEM text is not kept in the config object', () => {
    const c = loadGitHubConfig({ GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY_FILE: '/run/key.pem' }, read);
    assert.ok(!JSON.stringify(c).includes('PRIVATE KEY'));
  });
});
