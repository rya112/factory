// RQ-10 (spec RNF2, section 8): no AI call outside the gateway. Only files under
// server/src/agent/ may import an Anthropic SDK or read ANTHROPIC_API_KEY.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const SCANNED_ROOTS = ['server/src', 'web/src'];
const ALLOWED_DIR = `server${sep}src${sep}agent${sep}`;

const FORBIDDEN: { name: string; test: (src: string) => boolean }[] = [
  { name: 'Anthropic SDK import', test: (src) => /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]@anthropic-ai\/[^'"]+['"]/.test(src) },
  { name: 'ANTHROPIC_API_KEY access', test: (src) => src.includes('ANTHROPIC_API_KEY') },
  { name: 'direct call to the Anthropic API', test: (src) => src.includes('api.anthropic.com') },
];

export function violations(source: string): string[] {
  return FORBIDDEN.filter((f) => f.test(source)).map((f) => f.name);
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
