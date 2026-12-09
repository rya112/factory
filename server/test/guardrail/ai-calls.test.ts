// Plan 001 RQ-10 (spec RNF2, section 8): no AI call outside the gateway. Only files under
// server/src/agent/ may import an Anthropic SDK or read ANTHROPIC_API_KEY.
// Plan 002 RQ-15: inside agent/, only engine/sdk-engine.ts imports SDK values (query); other files
// may import types only. Every task id used in a run({ task: ... }) call exists in the catalog.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isTaskId } from '../../src/agent/catalog/index.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const SCANNED_ROOTS = ['server/src', 'web/src'];
const ALLOWED_DIR = `server${sep}src${sep}agent${sep}`;
const SDK_ENGINE = `server${sep}src${sep}agent${sep}engine${sep}sdk-engine.ts`;

const FORBIDDEN: { name: string; test: (src: string) => boolean }[] = [
  { name: 'Anthropic SDK import', test: (src) => /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]@anthropic-ai\/[^'"]+['"]/.test(src) },
  { name: 'ANTHROPIC_API_KEY access', test: (src) => src.includes('ANTHROPIC_API_KEY') },
  { name: 'direct call to the Anthropic API', test: (src) => src.includes('api.anthropic.com') },
];

export function violations(source: string): string[] {
  return FORBIDDEN.filter((f) => f.test(source)).map((f) => f.name);
}

/** Imports of SDK values (anything but `import type`), static or dynamic. */
export function sdkValueImports(source: string): number {
  const staticValue = [...source.matchAll(/^\s*import\s+(?!type\b)[^;]*?from\s*['"]@anthropic-ai\/[^'"]+['"]/gm)];
  const dynamic = [...source.matchAll(/(?:import|require)\s*\(\s*['"]@anthropic-ai\//g)];
  const reexport = [...source.matchAll(/^\s*export\s+(?!type\b)[^;]*?from\s*['"]@anthropic-ai\/[^'"]+['"]/gm)];
  return staticValue.length + dynamic.length + reexport.length;
}

/** Literal task ids passed to run({ task: '...' }). */
export function runTaskIds(source: string): string[] {
  return [...source.matchAll(/\.run\(\s*\{[^}]*?\btask:\s*['"`]([^'"`]+)['"`]/g)].map((m) => m[1] as string);
}

function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (/\.(ts|tsx|js|mjs|cjs|jsx)$/.test(entry)) yield p;
  }
}

describe('RQ-10: AI calls only through the gateway', () => {
  test('the detector catches each forbidden pattern (positive control)', () => {
    assert.deepEqual(violations(`import { query } from '@anthropic-ai/claude-agent-sdk';`), ['Anthropic SDK import']);
    assert.deepEqual(violations(`const A = await import("@anthropic-ai/sdk");`), ['Anthropic SDK import']);
    assert.deepEqual(violations(`const k = process.env.ANTHROPIC_API_KEY;`), ['ANTHROPIC_API_KEY access']);
    assert.deepEqual(violations(`fetch('https://api.anthropic.com/v1/messages')`), ['direct call to the Anthropic API']);
    assert.deepEqual(violations(`import Fastify from 'fastify';`), []);
  });

  test('no file outside server/src/agent/ calls the AI', () => {
    const found: string[] = [];
    for (const root of SCANNED_ROOTS) {
      let dir: string;
      try {
        dir = join(REPO, root);
        statSync(dir);
      } catch {
        continue;
      }
      for (const f of files(dir)) {
        const rel = relative(REPO, f);
        if (rel.startsWith(ALLOWED_DIR)) continue;
        for (const v of violations(readFileSync(f, 'utf8'))) found.push(`${rel}: ${v}`);
      }
    }
    assert.deepEqual(found, []);
  });

  test('the web interface never depends on an Anthropic SDK', () => {
    const json = JSON.parse(readFileSync(join(REPO, 'web/package.json'), 'utf8')) as { dependencies?: object; devDependencies?: object };
    const deps = Object.keys({ ...json.dependencies, ...json.devDependencies }).filter((d) => d.startsWith('@anthropic-ai/'));
    assert.deepEqual(deps, []);
  });
});

function serverSources(): { rel: string; src: string }[] {
  const out: { rel: string; src: string }[] = [];
  for (const f of files(join(REPO, 'server/src'))) out.push({ rel: relative(REPO, f), src: readFileSync(f, 'utf8') });
  return out;
}

describe('plan 002 RQ-15: the SDK is called only by the engine, tasks only from the catalog', () => {
  test('the detectors catch each pattern (positive control)', () => {
    assert.equal(sdkValueImports(`import { query } from '@anthropic-ai/claude-agent-sdk';`), 1);
    assert.equal(sdkValueImports(`import { type Options, query } from "@anthropic-ai/claude-agent-sdk";`), 1);
    assert.equal(sdkValueImports(`const m = await import('@anthropic-ai/claude-agent-sdk');`), 1);
    assert.equal(sdkValueImports(`export { query } from '@anthropic-ai/claude-agent-sdk';`), 1);
    assert.equal(sdkValueImports(`import type { Options } from '@anthropic-ai/claude-agent-sdk';`), 0);
    assert.deepEqual(runTaskIds(`await gateway.run({ task: 'triage', data: { a: 'b' } })`), ['triage']);
    assert.deepEqual(
      runTaskIds(`gw.run({
  repo: 'o/r',
  task: "plan",
})`),
      ['plan'],
    );
  });

  test('only engine/sdk-engine.ts imports SDK values', () => {
    const found = serverSources()
      .filter(({ rel, src }) => rel !== SDK_ENGINE && sdkValueImports(src) > 0)
      .map(({ rel }) => rel);
    assert.deepEqual(found, []);
  });

  test('sdk-engine.ts is where query() is imported (the check is not vacuous)', () => {
    assert.equal(sdkValueImports(readFileSync(join(REPO, SDK_ENGINE), 'utf8')), 1);
  });

  test('every literal task id in run({ task }) exists in the catalog', () => {
    const unknown = serverSources().flatMap(({ rel, src }) =>
      runTaskIds(src)
        .filter((id) => !isTaskId(id))
        .map((id) => `${rel}: ${id}`),
    );
    assert.deepEqual(unknown, []);
  });
});

describe('plan 003: the GitHub API is reached only through server/src/github/', () => {
  const GITHUB_DIR = `server${sep}src${sep}github${sep}`;
  test('no file outside server/src/github/ names the GitHub API host', () => {
    const found = serverSources()
      .filter(({ rel, src }) => !rel.startsWith(GITHUB_DIR) && src.includes('api.github.com'))
      .map(({ rel }) => rel);
    assert.deepEqual(found, []);
  });

  test('positive control: the client itself names it', () => {
    assert.ok(readFileSync(join(REPO, 'server/src/github/client.ts'), 'utf8').includes('api.github.com'));
  });
});

describe('plan 004: git is the only other channel to GitHub, and it lives in github/checkout.ts', () => {
  const CHECKOUT = `server${sep}src${sep}github${sep}checkout.ts`;
  // pg_dump for the backup before migrations (plan 001): the only other process the Factory starts.
  const MIGRATE_CLI = `server${sep}src${sep}db${sep}migrate-cli.ts`;
  const spawnsProcess = (src: string) => /['"]node:child_process['"]|['"]child_process['"]/.test(src);
  test('only checkout.ts (and the pg_dump backup) starts processes; only the client hands out a raw token (contentsReadToken)', () => {
    const procs = serverSources()
      .filter(({ rel, src }) => rel !== CHECKOUT && rel !== MIGRATE_CLI && spawnsProcess(src))
      .map(({ rel }) => rel);
    assert.deepEqual(procs, []);
    const tokenUsers = serverSources()
      .filter(({ rel, src }) => rel !== CHECKOUT && !rel.endsWith(`github${sep}client.ts`) && src.includes('contentsReadToken'))
      .map(({ rel }) => rel);
    assert.deepEqual(tokenUsers, []);
  });

  test('#14: issue writes only through the safe transition; labels created only by labels.ts', () => {
    const TRANSITION = `server${sep}src${sep}workflow${sep}transition.ts`;
    const LABELS_FILE = `server${sep}src${sep}github${sep}labels.ts`;
    const CLIENT = `server${sep}src${sep}github${sep}client.ts`;
    const calls = (src: string, op: string) => new RegExp(`\\.${op}\\(`).test(src);
    const found: string[] = [];
    for (const { rel, src } of serverSources()) {
      if (rel === CLIENT) continue;
      for (const op of ['createIssueComment', 'addIssueLabels', 'removeIssueLabel']) {
        if (rel !== TRANSITION && calls(src, op)) found.push(`${rel}: ${op}`);
      }
      if (rel !== LABELS_FILE && calls(src, 'createLabel')) found.push(`${rel}: createLabel`);
    }
    assert.deepEqual(found, []);
    // Positive control.
    assert.ok(calls(readFileSync(join(REPO, 'server/src/workflow/transition.ts'), 'utf8'), 'createIssueComment'));
  });

  test('positive control: checkout.ts does start git', () => {
    assert.ok(spawnsProcess(readFileSync(join(REPO, 'server/src/github/checkout.ts'), 'utf8')));
  });
});
