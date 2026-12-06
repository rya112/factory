// The whole production path without network: AgentGateway + production catalog + SdkEngine
// (real SDK process) against the fake Anthropic API (plan 002, RQ-4, RQ-10, RQ-13).

import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { SdkEngine } from '../../../src/agent/engine/sdk-engine.ts';
import { AgentGateway } from '../../../src/agent/gateway.ts';
import { MemoryLedger } from '../../../src/agent/ledger.ts';
import { SYSTEM_RULES } from '../../../src/agent/prompt.ts';
import { type Loose, SCENARIO_MARKER } from '../support/fake-anthropic-api.ts';
import { api, closeApi } from '../support/scenario.ts';

after(closeApi);

// Low-entropy fake in the sk-ant- format: matches the masking rule, not a secret scanner.
const FAKE_KEY = ['sk', '-ant-', 'api03-', 'x'.repeat(24)].join('');

async function setup(finalOutput: unknown) {
  const a = await api();
  a.setScript([], finalOutput);
  const ledger = new MemoryLedger();
  const gateway = new AgentGateway({ engine: new SdkEngine({ apiKey: 'sk-ant-fake-contract-test-key', apiBaseUrl: a.url }), ledger });
  return { a, ledger, gateway };
}

function mainRequests(a: Awaited<ReturnType<typeof api>>): Loose[] {
  return a.requests
    .filter((r) => r.url.startsWith('/v1/messages') && JSON.stringify(r.body?.messages?.[0] ?? '').includes(SCENARIO_MARKER))
    .map((r) => r.body);
}

describe('gateway + SdkEngine + fake API', () => {
  test('diagnostic task: ok, validated output, cost and transcript recorded', async () => {
    const token = `${SCENARIO_MARKER}-42`;
    const { a, ledger, gateway } = await setup({ echo: token, status: 'ok' });
    const r = await gateway.run({ task: 'diagnostic', data: { token } });
    assert.equal(r.status, 'ok', r.error);
    assert.deepEqual(r.output, { echo: token, status: 'ok' });
    assert.ok(r.costUsd > 0, 'cost from the SDK result');

    const run = ledger.get(r.runId);
    assert.equal(run.status, 'ok');
    assert.ok(
      run.events.some((e) => e.kind === 'result'),
      'transcript has the result message',
    );
    assert.ok((run.result?.usage.inputTokens ?? 0) > 0);

    const body = mainRequests(a)[0];
    assert.ok(body, 'the main loop reached the fake API');
    const system = JSON.stringify(body.system);
    assert.ok(system.includes(JSON.stringify(SYSTEM_RULES).slice(1, 80)), 'fixed rules in the system prompt');
    assert.match(system, /<task id=\\"diagnostic\\" version=\\"1\\">/);
    const tools = (body.tools ?? []).map((t: Loose) => t.name);
    for (const forbidden of ['Bash', 'Read', 'Write', 'Edit', 'Grep', 'Glob', 'WebFetch', 'WebSearch']) {
      assert.ok(!tools.includes(forbidden), `${forbidden} offered at level none: ${tools}`);
    }
    assert.ok(tools.includes('StructuredOutput'));
  });

  test('output outside the schema is never accepted (the SDK re-asks until max turns)', async () => {
    const { gateway, ledger } = await setup({ echo: 'x', status: 'not-ok', extra: 1 });
    const r = await gateway.run({ task: 'diagnostic', data: { token: `${SCENARIO_MARKER}-bad` } });
    assert.equal(r.status, 'max_turns', r.error);
    assert.equal(r.output, undefined);
    assert.ok(r.costUsd > 0, 'cost of the failed run is still recorded');
    assert.ok((ledger.get(r.runId).result?.turns ?? 0) >= 3);
  });

  test('a secret in the data never reaches the API', async () => {
    const { a, gateway } = await setup({ echo: 'x', status: 'ok' });
    const r = await gateway.run({ task: 'diagnostic', data: { token: `${SCENARIO_MARKER} ${FAKE_KEY}` } });
    assert.equal(r.status, 'ok', r.error);
    const sent = JSON.stringify(a.requests.map((q) => q.body));
    assert.ok(!sent.includes(FAKE_KEY), 'secret sent to the API');
    assert.ok(sent.includes('[masked:anthropic-key]'));
  });
});
