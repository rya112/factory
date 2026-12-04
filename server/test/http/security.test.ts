// RQ-3 to RQ-7: negative security tests of the interface (spec RNF1, section 8).
// app.inject(): no network. The web build is a fixture with an inline theme script, so the CSP
// hash and the SPA route are exercised exactly as in production.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { after, before, describe, test } from 'node:test';
import type { FastifyInstance, InjectOptions } from 'fastify';
import type { Config } from '../../src/config/config.ts';
import type { Pool } from '../../src/db/pool.ts';
import { buildApp, PUBLIC_ROUTES } from '../../src/http/app.ts';
import { contentSecurityPolicy, scriptHash } from '../../src/http/security/headers.ts';
import { loggerOptions, REDACT_PATHS } from '../../src/log/redaction.ts';

const HOST = 'localhost:8080';
const ORIGIN = 'http://localhost:8080';
const THEME_SCRIPT = "document.documentElement.dataset.theme='dark';";

const webDist = mkdtempSync(join(tmpdir(), 'factory-web-'));
mkdirSync(join(webDist, 'assets'));
writeFileSync(
  join(webDist, 'index.html'),
  `<!doctype html><html><head><script>${THEME_SCRIPT}</script><script type="module" src="/assets/app.js"></script></head><body></body></html>`,
);
writeFileSync(join(webDist, 'assets', 'app.js'), 'console.log(1);');
writeFileSync(join(webDist, '.env'), 'SECRET=1');

const config: Config = {
  env: 'test',
  port: 8080,
  host: '127.0.0.1',
  databaseUrl: 'postgres://u:p@localhost/factory_test_x',
  owner: 'octocat',
  allowedHosts: [HOST],
  allowedOrigins: [ORIGIN],
  sessionSecret: 'x'.repeat(32),
  webDist,
  logLevel: 'info',
};

const fakePool = { query: async () => ({ rows: [{ '?column?': 1 }] }) } as unknown as Pool;

const logLines: string[] = [];
const sink = new Writable({
  write(chunk, _enc, cb) {
    logLines.push(String(chunk));
    cb();
  },
});

let app: FastifyInstance;
let publicRoutes: () => string[];

before(async () => {
  const base = loggerOptions('info') as object;
  const built = await buildApp({ config, pool: fakePool, logger: { ...base, stream: sink } as never });
  app = built.app;
  publicRoutes = built.publicRoutes;
  await app.ready();
});
after(async () => {
  await app.close();
  rmSync(webDist, { recursive: true, force: true });
});

const req = (o: { method?: InjectOptions['method']; url?: string; headers?: Record<string, string>; payload?: object }) =>
  app.inject({ method: 'GET', url: '/healthz', ...o, headers: { host: HOST, ...o.headers } });

describe('RQ-3: Host allowlist', () => {
  test('allowed host reaches the public route', async () => {
    assert.equal((await req({})).statusCode, 200);
  });
  for (const host of ['evil.example', 'localhost:9999', 'localhost', '127.0.0.1:8080']) {
    test(`Host ${host} -> 421`, async () => {
      assert.equal((await req({ headers: { host } })).statusCode, 421);
    });
  }
});

describe('RQ-4: Origin allowlist and CSRF', () => {
  test('same-origin GET with Origin passes', async () => {
    assert.equal((await req({ headers: { origin: ORIGIN } })).statusCode, 200);
  });
  for (const origin of ['https://evil.example', 'null', 'http://localhost:8080.evil.example', 'http://LOCALHOST:8080']) {
    test(`Origin ${origin} -> 403`, async () => {
      assert.equal((await req({ headers: { origin } })).statusCode, 403);
    });
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
    test(`${method} without Origin -> 403`, async () => {
      const r = await req({ method, url: '/api/anything', payload: { a: 1 } });
      assert.equal(r.statusCode, 403);
    });
  }
  test('POST with allowed Origin still needs authentication -> 401', async () => {
    assert.equal((await req({ method: 'POST', url: '/api/anything', headers: { origin: ORIGIN }, payload: {} })).statusCode, 401);
  });
  test('CORS never reflects an origin', async () => {
    for (const origin of [ORIGIN, 'https://evil.example']) {
      const r = await req({ method: 'OPTIONS', url: '/api/anything', headers: { origin, 'access-control-request-method': 'POST' } });
      assert.equal(r.headers['access-control-allow-origin'], undefined);
    }
  });
});

describe('RQ-5: closed by default', () => {
  for (const url of ['/api/anything', '/api/', '/api/admin/users']) {
    test(`${url} without credentials -> 401`, async () => {
      assert.equal((await req({ url })).statusCode, 401);
    });
  }
  for (const q of ['token=x', 'access_token=x', 'session=x', 'api_key=x', 'TOKEN=x', 'a=1&key=x']) {
    test(`credential in query (${q}) -> 400, even on a public route`, async () => {
      assert.equal((await req({ url: `/healthz?${q}` })).statusCode, 400);
      assert.equal((await req({ url: `/api/anything?${q}` })).statusCode, 400);
    });
  }
  test('every public route is in the known list', () => {
    const unknown = publicRoutes().filter((r) => !PUBLIC_ROUTES.has(r) && !PUBLIC_ROUTES.has(r.replace(/^HEAD /, 'GET ')));
    assert.deepEqual(unknown, []);
    assert.ok(publicRoutes().includes('GET /healthz'));
  });
  test('the SPA route serves index.html and assets; dotfiles and traversal are not served', async () => {
    const page = await req({ url: '/settings/x' });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /<!doctype html>/);
    const asset = await req({ url: '/assets/app.js' });
    assert.equal(asset.body, 'console.log(1);');
    for (const url of ['/.env', '/assets/../.env', '/assets/%2e%2e/.env', '/assets/.env']) {
      const r = await req({ url });
      assert.doesNotMatch(r.body, /SECRET=1/, url);
    }
  });
});

describe('RQ-6: security headers', () => {
  test('CSP without unsafe-* and with the theme script hash', async () => {
    const r = await req({ url: '/' });
    const csp = String(r.headers['content-security-policy']);
    assert.doesNotMatch(csp, /unsafe-/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.ok(csp.includes(scriptHash(THEME_SCRIPT)), csp);
    assert.equal(csp, contentSecurityPolicy([scriptHash(THEME_SCRIPT)]));
  });
  test('headers present on refusals too', async () => {
    const r = await req({ url: '/api/x' });
    assert.equal(r.statusCode, 401);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['referrer-policy'], 'no-referrer');
    assert.ok(r.headers['content-security-policy']);
  });
});

describe('RQ-7: logs', () => {
  test('no credentials, cookies or query strings in the logs; refusals logged with reason', async () => {
    logLines.length = 0;
    await req({ url: '/api/x?token=leaked-query-token', headers: { authorization: 'Bearer leaked-bearer', cookie: 'sid=leaked-cookie' } });
    await req({ url: '/api/y', headers: { authorization: 'Bearer leaked-bearer' } });
    const all = logLines.join('');
    assert.doesNotMatch(all, /leaked-query-token|leaked-bearer|leaked-cookie/);
    assert.match(all, /"reason":"credential_in_query"/);
    assert.match(all, /"reason":"unauthenticated"/);
  });
  test('redaction list covers the sensitive headers', () => {
    assert.ok(REDACT_PATHS.includes('req.headers.authorization'));
    assert.ok(REDACT_PATHS.includes('req.headers.cookie'));
  });
});

describe('rate limiting', () => {
  test('/healthz answers 429 after its per-minute limit', async () => {
    const { HEALTH_LIMIT_PER_MINUTE } = await import('../../src/http/routes/health.ts');
    const { app: limited } = await buildApp({ config: { ...config, webDist: '/nonexistent' }, pool: fakePool, logger: false });
    try {
      const codes: number[] = [];
      for (let i = 0; i < HEALTH_LIMIT_PER_MINUTE + 1; i++) {
        codes.push((await limited.inject({ url: '/healthz', headers: { host: HOST } })).statusCode);
      }
      assert.equal(codes.filter((c) => c === 200).length, HEALTH_LIMIT_PER_MINUTE);
      assert.equal(codes.at(-1), 429);
    } finally {
      await limited.close();
    }
  });

  test('refused requests (wrong Host) do not consume the budget', async () => {
    const { app: limited } = await buildApp({ config: { ...config, webDist: '/nonexistent' }, pool: fakePool, logger: false });
    try {
      for (let i = 0; i < 100; i++) await limited.inject({ url: '/healthz', headers: { host: 'evil.example' } });
      assert.equal((await limited.inject({ url: '/healthz', headers: { host: HOST } })).statusCode, 200);
    } finally {
      await limited.close();
    }
  });
});
