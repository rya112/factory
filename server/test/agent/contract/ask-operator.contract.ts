// ask_operator through the production path without network: AgentGateway + catalog + SdkEngine
// (real SDK process, in-process MCP server) against the fake Anthropic API (plan 005, RQ-11, RQ-12).

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import type { TaskData } from '../../../src/agent/catalog/index.ts';
import { SdkEngine } from '../../../src/agent/engine/sdk-engine.ts';
import { AgentGateway } from '../../../src/agent/gateway.ts';
import { MemoryLedger } from '../../../src/agent/ledger.ts';
import { ASK_OPERATOR_TOOL } from '../../../src/agent/permissions.ts';
import { planOutput } from '../../workflow/support/plan-output.ts';
import { type Loose, SCENARIO_MARKER } from '../support/fake-anthropic-api.ts';
import { api, closeApi } from '../support/scenario.ts';

// The plan task runs at read level, in the checkout: here an empty directory.
const workdir = mkdtempSync(join(tmpdir(), 'factory-ask-operator-'));
after(async () => {
  await closeApi();
  rmSync(workdir, { recursive: true, force: true });
});

const DATA: TaskData<'plan'> = {
  issue: '{"number":1,"title":"Export"}',
  body: `${SCENARIO_MARKER}: export reports as CSV.`,
  comments: '(none)',
  triage: '(no triage recorded)',
  known_issues: '(none)',
  operator_answers: '(none)',
  language: 'English',
  code: 'not available (contract test). Do not use tools.',
  current_plan: '(none: this is the first version)',
  review: '(none)',
  round: '(none: first version)',
};

const ask = (n: number) => ({
  name: ASK_OPERATOR_TOOL,
  input: { question: `Question ${n}?`, why: 'It changes the plan.', options: ['yes', 'no'] },
});

async function setup(calls: { name: string; input: Record<string, unknown> }[], finalOutput: unknown) {
  const a = await api();
  a.setScript(calls, finalOutput);
  const gateway = new AgentGateway({
    engine: new SdkEngine({ apiKey: 'sk-ant-fake-contract-test-key', apiBaseUrl: a.url }),
    ledger: new MemoryLedger(),
  });
  return { a, gateway };
}

function offeredTools(a: Awaited<ReturnType<typeof api>>): string[] {
  const body = a.requests
    .filter((r) => r.url.startsWith('/v1/messages') && JSON.stringify(r.body?.messages?.[0] ?? '').includes(SCENARIO_MARKER))
    .map((r) => r.body)[0];
  assert.ok(body, 'the main loop reached the fake API');
  return (body.tools ?? []).map((t: Loose) => t.name);
}

describe('ask_operator: gateway + SdkEngine + fake API', () => {
  test('the plan task offers it; questions are collected up to the limit, the extra one is refused', async () => {
    const { a, gateway } = await setup([ask(1), ask(2), ask(3), ask(4)], planOutput({ status: 'waiting_for_operator' }));
    const r = await gateway.run({ task: 'plan', data: DATA, workdir });
    assert.equal(r.status, 'ok', r.error);
    assert.ok(offeredTools(a).includes(ASK_OPERATOR_TOOL));
    assert.deepEqual(
      r.questions?.map((q) => q.question),
      ['Question 1?', 'Question 2?', 'Question 3?'],
    );
    const results = a.toolResults();
    assert.equal(results.get(0)?.isError, false);
    assert.equal(results.get(3)?.isError, true, 'the fourth question is over the limit');
  });

  test('allowQuestions false (last round): not offered, and a call never reaches it', async () => {
    const { a, gateway } = await setup([ask(1)], planOutput());
    const r = await gateway.run({ task: 'plan', data: DATA, workdir, allowQuestions: false });
    assert.ok(!offeredTools(a).includes(ASK_OPERATOR_TOOL));
    assert.equal(r.questions, undefined);
    assert.equal(a.toolResults().get(0)?.isError, true);
  });

  test('a task without askOperator in the catalog never gets the tool', async () => {
    const { a, gateway } = await setup([ask(1)], { echo: `${SCENARIO_MARKER}-q`, status: 'ok' });
    const r = await gateway.run({ task: 'diagnostic', data: { token: `${SCENARIO_MARKER}-q` } });
    assert.equal(r.status, 'ok', r.error);
    assert.ok(!offeredTools(a).includes(ASK_OPERATOR_TOOL));
    assert.equal(r.questions, undefined);
    assert.equal(a.toolResults().get(0)?.isError, true);
  });
});
