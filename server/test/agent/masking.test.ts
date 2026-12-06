// RQ-13: masking of known secret formats, with negative controls (plan 002, risk R-4).
// Samples are assembled at run time so secret scanners do not flag this file.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { MASK_KINDS, mask, maskDeep } from '../../src/agent/masking.ts';

const j = (...parts: string[]) => parts.join('');
const body = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0';

const SAMPLES: { kind: string; secret: string; text: (s: string) => string; secretPart?: string }[] = [
  { kind: 'github-token', secret: j('gh', 'p_', body.slice(0, 36)), text: (s) => `token is ${s} ok` },
  { kind: 'github-token', secret: j('gh', 's_', body.slice(0, 36)), text: (s) => `GITHUB_TOKEN=${s}` },
  { kind: 'github-token', secret: j('gh', 'o_', body.slice(0, 36)), text: (s) => `"${s}"` },
  { kind: 'github-token', secret: j('github', '_pat_', '11ABCDEFG0', body), text: (s) => `pat: ${s}` },
  { kind: 'anthropic-key', secret: j('sk', '-ant-', 'api03-', body), text: (s) => `ANTHROPIC_API_KEY=${s}` },
  { kind: 'aws-access-key', secret: j('AK', 'IA', 'IOSFODNN7EXAMPLE'), text: (s) => `aws_access_key_id = ${s}` },
  {
    kind: 'private-key',
    secret: j('-----BEGIN ', 'RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA', body, '\n-----END RSA ', 'PRIVATE KEY-----'),
    text: (s) => `key:\n${s}\nafter`,
  },
  {
    kind: 'private-key',
    secret: j('-----BEGIN ', 'OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA', body),
    text: (s) => `truncated key ${s}`,
  },
  {
    kind: 'jwt',
    secret: j('eyJ', 'hbGciOiJIUzI1NiJ9', '.', 'eyJ', 'zdWIiOiIxMjM0NTY3ODkwIn0', '.', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'),
    text: (s) => `cookie=${s};`,
  },
  {
    kind: 'authorization',
    secret: j('Authorization: Bearer ', body),
    secretPart: body,
    text: (s) => `curl -H "${s}" https://api.example`,
  },
  { kind: 'authorization', secret: j('authorization: token ', body), secretPart: body, text: (s) => s },
  { kind: 'bearer', secret: j('Bearer ', body), secretPart: body, text: (s) => `use ${s} for the call` },
  {
    kind: 'url-credentials',
    secret: j('https://user:', 'hunter2pass', '@github.com/o/r.git'),
    secretPart: 'hunter2pass',
    text: (s) => `remote ${s}`,
  },
  {
    kind: 'url-credentials',
    secret: j('postgres://factory:', 'pg-secret-pw', '@db:5432/factory'),
    secretPart: 'pg-secret-pw',
    text: (s) => `DATABASE_URL=${s}`,
  },
];

describe('RQ-13: secrets are masked', () => {
  for (const s of SAMPLES) {
    test(`${s.kind}: ${s.text('<secret>').slice(0, 40)}`, () => {
      const out = mask(s.text(s.secret));
      assert.ok(!out.includes(s.secretPart ?? s.secret), `secret survived: ${out}`);
      assert.match(out, new RegExp(`\\[masked:${s.kind}\\]`));
    });
  }

  test('every rule has at least one sample', () => {
    const covered = new Set(SAMPLES.map((s) => s.kind));
    assert.deepEqual(
      MASK_KINDS.filter((k) => !covered.has(k)),
      [],
    );
  });

  test('text around the secret is kept', () => {
    const out = mask(`before ${j('gh', 'p_', body.slice(0, 36))} after`);
    assert.equal(out, 'before [masked:github-token] after');
  });

  test('maskDeep masks nested strings and keys and keeps other values', () => {
    const secret = j('sk', '-ant-', 'api03-', body);
    const out = maskDeep({ a: [secret, 1, true, null], b: { [secret]: { c: `x ${secret}` } } });
    assert.ok(!JSON.stringify(out).includes(secret));
    assert.deepEqual(out.a.slice(1), [1, true, null]);
  });
});

describe('RQ-13: negative controls stay intact', () => {
  const keep = [
    'commit 3aeec45b1f0c9d8e7a6b5c4d3e2f1a0b9c8d7e6f fixes the bug',
    'request id 123e4567-e89b-12d3-a456-426614174000',
    'The token generation step uses a bearer of bad news; authorization is required.',
    'See https://github.com/rya112/factory/issues/3 and mailto:someone@example.com',
    'sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    'git@github.com:owner/repo.git',
    'ghp_short and sk-ant- alone are not keys',
    'const AKIA = 1; // AKIA prefix without a key',
  ];
  for (const text of keep) {
    test(text.slice(0, 50), () => assert.equal(mask(text), text));
  }
});
