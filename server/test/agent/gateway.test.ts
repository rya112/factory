// AgentGateway with the scripted FakeEngine and the in-memory ledger (plan 002, section 6).
// The Postgres ledger (budget, audit, transcripts) is tested in the second PR of the plan.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { TaskDefinition } from '../../src/agent/catalog/index.ts';
import { loadAgentConfig } from '../../src/agent/config.ts';
import { FakeEngine, type FakeOutcome } from '../../src/agent/engine/fake-engine.ts';
import { AgentGateway, SAFETY_CEILING_FACTOR } from '../../src/agent/gateway.ts';
import { MemoryLedger } from '../../src/agent/ledger.ts';
import { ConfigError } from '../../src/config/config.ts';

const schema = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
  additionalProperties: false,
};

const TEST_TASKS = {
  echo: {
    description: 'Test task at level none.',
    promptVersion: 2,
    variables: ['text'],
    model: 'claude-haiku-5-5',
    level: 'none',
    ceilingUsd: 0.5,
    maxTurns: 4,
    outputSchema: schema,
  },
  reader: {
    description: 'Test task at level read.',
    promptVersion: 1,
    variables: ['text'],
    model: 'claude-haiku-5-5',
    level: 'read',
    ceilingUsd: 1,
    maxTurns: 10,
    outputSchema: schema,
  },
  writer: {
    description: 'Test task at level write.',
    promptVersion: 1,
    variables: ['text'],
    model: 'claude-haiku-5-5',
    level: 'write',
    ceilingUsd: 1,
    maxTurns: 10,
    outputSchema: schema,
  },
  asker: {
    description: 'Test task at level read that may ask the operator.',
    promptVersion: 1,
    variables: ['text'],
    model: 'claude-haiku-5-5',
    level: 'read',
    ceilingUsd: 1,
    maxTurns: 10,
    outputSchema: schema,
    askOperator: { maxQuestions: 2 },
  },
  shared: {
    description: 'Test task that reuses the prompt of another task.',
    promptVersion: 1,
    prompt: 'echo',
    variables: ['text'],
    model: 'claude-haiku-5-5',
    level: 'none',
    ceilingUsd: 0.5,
    maxTurns: 4,
    outputSchema: schema,
  },
} as const satisfies Record<string, TaskDefinition>;

const SECRET = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');

function setup(outcome: FakeOutcome | ((r: never) => FakeOutcome) = { output: { answer: 'hi' } }, opts: { noKey?: boolean } = {}) {
  const engine = new FakeEngine(outcome as FakeOutcome);
  const ledger = new MemoryLedger();
  const gateway = new AgentGateway({
    engine: opts.noKey ? undefined : engine,
    ledger,
    tasks: TEST_TASKS,
    templates: (id) => `Task ${id}: process {{text}}.`,
  });
  return { engine, ledger, gateway };
}

describe('RQ-1: runs go through the catalog', () => {
  test('happy path: output validated, run recorded', async () => {
    const { gateway, ledger, engine } = setup({ output: { answer: 'hi' }, costUsd: 0.02, turns: 2 });
    const r = await gateway.run({ task: 'echo', data: { text: 'hello' }, repo: 'o/r', subject: '#7' });
    assert.equal(r.status, 'ok');
    assert.deepEqual(r.output, { answer: 'hi' });
    assert.equal(r.costUsd, 0.02);
    const run = ledger.get(r.runId);
    assert.equal(run.status, 'ok');
    assert.deepEqual(run.identity, {
      task: 'echo',
      promptVersion: 2,
      model: 'claude-haiku-5-5',
      level: 'none',
      repo: 'o/r',
      subject: '#7',
      ceilingUsd: 0.5,
    });
    assert.equal(run.result?.turns, 2);
    assert.equal(engine.requests.length, 1);
  });

  test('engine request comes from the task definition only', async () => {
    const { gateway, engine } = setup();
    await gateway.run({ task: 'echo', data: { text: 'hello' } });
    const req = engine.requests[0];
    assert.ok(req);
    assert.equal(req.level, 'none');
    assert.equal(req.model, 'claude-haiku-5-5');
    assert.equal(req.maxTurns, 4);
    assert.deepEqual(req.outputSchema, schema);
    assert.equal(req.cwd, undefined);
    assert.match(req.systemPrompt, /<task id="echo" version="2">\nTask echo: process the <data name="text"> block\.\n<\/task>/);
    assert.equal(req.userPrompt, '<data name="text">\nhello\n</data>');
  });

  test('unknown task (bypassing the types) is refused and recorded', async () => {
    const { gateway, ledger, engine } = setup();
    const r = await gateway.run({ task: 'nope' as 'echo', data: { text: 'x' } });
    assert.equal(r.status, 'unknown_task');
    assert.equal(ledger.get(r.runId).status, 'unknown_task');
    assert.equal(engine.requests.length, 0);
  });

  test('missing or extra data is invalid_input; engine not called', async () => {
    const { gateway, engine } = setup();
    assert.equal((await gateway.run({ task: 'echo', data: {} as { text: string } })).status, 'invalid_input');
    assert.equal((await gateway.run({ task: 'echo', data: { text: 'a', more: 'b' } as { text: string } })).status, 'invalid_input');
    assert.equal(engine.requests.length, 0);
  });

  test('oversized data is invalid_input', async () => {
    const { gateway } = setup();
    const r = await gateway.run({ task: 'echo', data: { text: 'x'.repeat(400_001) } });
    assert.equal(r.status, 'invalid_input');
    assert.match(r.error ?? '', /too large/);
  });
});

describe('RQ-6: write level is refused until the container executor exists', () => {
  test('write task → write_level_unavailable, engine not called', async () => {
    const { gateway, engine, ledger } = setup();
    const r = await gateway.run({ task: 'writer', data: { text: 'x' }, workdir: '/tmp/w' });
    assert.equal(r.status, 'write_level_unavailable');
    assert.equal(engine.requests.length, 0);
    assert.equal(ledger.get(r.runId).identity.level, 'write');
  });

  test('read task requires a workdir; none task refuses one', async () => {
    const { gateway, engine } = setup();
    assert.equal((await gateway.run({ task: 'reader', data: { text: 'x' } })).status, 'invalid_input');
    assert.equal((await gateway.run({ task: 'echo', data: { text: 'x' }, workdir: '/tmp/w' })).status, 'invalid_input');
    assert.equal(engine.requests.length, 0);
    await gateway.run({ task: 'reader', data: { text: 'x' }, workdir: '/tmp/w' });
    assert.equal(engine.requests[0]?.cwd, '/tmp/w');
  });
});

describe('D-4: output is validated by the gateway', () => {
  test('output outside the schema → invalid_output, output not returned', async () => {
    const { gateway, ledger } = setup({ output: { answer: 1, extra: true } });
    const r = await gateway.run({ task: 'echo', data: { text: 'x' } });
    assert.equal(r.status, 'invalid_output');
    assert.equal(r.output, undefined);
    assert.match(r.error ?? '', /does not match the schema/);
    assert.equal(ledger.get(r.runId).result?.output, undefined);
  });

  test('finished without structured output → invalid_output', async () => {
    const { gateway } = setup({ status: 'no_output' });
    assert.equal((await gateway.run({ task: 'echo', data: { text: 'x' } })).status, 'invalid_output');
  });
});

describe('RQ-8: limits and failures never throw', () => {
  test('maxBudgetUsd = 2x the task ceiling', async () => {
    const { gateway, engine } = setup();
    await gateway.run({ task: 'echo', data: { text: 'x' } });
    assert.equal(engine.requests[0]?.maxBudgetUsd, TEST_TASKS.echo.ceilingUsd * SAFETY_CEILING_FACTOR);
  });

  test('safety ceiling reached → error with cost recorded', async () => {
    const { gateway, ledger } = setup({ status: 'max_budget', costUsd: 1.01, error: 'max_budget_usd reached' });
    const r = await gateway.run({ task: 'echo', data: { text: 'x' } });
    assert.equal(r.status, 'error');
    assert.equal(r.costUsd, 1.01);
    assert.match(r.error ?? '', /max_budget_usd/);
    assert.equal(ledger.get(r.runId).result?.costUsd, 1.01);
  });

  test('max turns → max_turns', async () => {
    const { gateway } = setup({ status: 'max_turns' });
    assert.equal((await gateway.run({ task: 'echo', data: { text: 'x' } })).status, 'max_turns');
  });

  test('engine crash → error, run finished in the ledger', async () => {
    const { gateway, ledger } = setup({ throws: 'boom' });
    const r = await gateway.run({ task: 'echo', data: { text: 'x' } });
    assert.equal(r.status, 'error');
    assert.match(r.error ?? '', /engine failure: boom/);
    assert.equal(ledger.get(r.runId).status, 'error');
  });

  test('budget refused by the ledger → budget_exceeded, engine not called', async () => {
    const { gateway, ledger, engine } = setup();
    ledger.refuseBudget = true;
    const r = await gateway.run({ task: 'echo', data: { text: 'x' } });
    assert.equal(r.status, 'budget_exceeded');
    assert.equal(engine.requests.length, 0);
    assert.equal(ledger.get(r.runId).status, 'budget_exceeded');
  });
});

describe('RQ-13: secrets never reach the model, the transcript or the result', () => {
  test('data is masked before the prompt', async () => {
    const { gateway, engine } = setup();
    await gateway.run({ task: 'echo', data: { text: `token ${SECRET}` } });
    const req = engine.requests[0];
    assert.ok(req && !req.userPrompt.includes(SECRET) && !req.systemPrompt.includes(SECRET));
    assert.match(req.userPrompt, /\[masked:github-token\]/);
  });

  test('transcript events, errors and output are masked', async () => {
    const { gateway, ledger } = setup({
      events: [{ kind: 'assistant', content: { text: `I found ${SECRET}`, nested: [SECRET] } }],
      output: { answer: `here: ${SECRET}` },
    });
    const r = await gateway.run({ task: 'echo', data: { text: 'x' } });
    const run = ledger.get(r.runId);
    assert.ok(!JSON.stringify(run).includes(SECRET), JSON.stringify(run));
    assert.ok(!JSON.stringify(r).includes(SECRET));
    assert.equal(run.events.length, 1);

    const failing = setup({ status: 'error', error: `api said ${SECRET}` });
    const f = await failing.gateway.run({ task: 'echo', data: { text: 'x' } });
    assert.ok(!(f.error ?? '').includes(SECRET));
  });
});

describe('RQ-14: without an API key the gateway refuses and nothing else breaks', () => {
  test('no key → not_configured, recorded', async () => {
    const { gateway, ledger } = setup(undefined, { noKey: true });
    const r = await gateway.run({ task: 'echo', data: { text: 'x' } });
    assert.equal(r.status, 'not_configured');
    assert.equal(ledger.get(r.runId).status, 'not_configured');
  });

  test('loadAgentConfig: absent or empty key is fine; malformed key fails without echoing it', () => {
    assert.equal(loadAgentConfig({}).apiKey, undefined);
    assert.equal(loadAgentConfig({ ANTHROPIC_API_KEY: '' }).apiKey, undefined);
    assert.equal(loadAgentConfig({ ANTHROPIC_API_KEY: 'sk-ant-api03-0123456789abcdef' }).apiKey, 'sk-ant-api03-0123456789abcdef');
    for (const bad of ['k3y9x', ' sk-ant-api03-0123456789abcdef', 'sk-ant-api03 0123456789abcdef']) {
      assert.throws(
        () => loadAgentConfig({ ANTHROPIC_API_KEY: bad }),
        (e: Error) => e instanceof ConfigError && !e.message.includes(bad.trim()),
      );
    }
  });
});

describe('plan 005 RQ-13: ask_operator only for the tasks that declare it', () => {
  const q = { question: 'Which export format?', why: 'Changes the design', options: ['CSV', 'JSON'] };

  test('declared: the engine is asked to offer it, with the limit; the questions come back masked', async () => {
    const { engine, gateway } = setup({ output: { answer: 'waiting' }, questions: [q, { ...q, question: `token ${SECRET}` }, q] });
    const r = await gateway.run({ task: 'asker', data: { text: 'x' }, workdir: '/w' });
    assert.equal(r.status, 'ok');
    assert.deepEqual(engine.requests[0]?.operatorQuestions, { max: 2 });
    assert.equal(r.questions?.length, 2, 'at most the limit');
    assert.ok(!JSON.stringify(r.questions).includes(SECRET), 'masked');
  });

  test('allowQuestions false withholds the tool for that run', async () => {
    const { engine, gateway } = setup({ output: { answer: 'x' }, questions: [q] });
    const r = await gateway.run({ task: 'asker', data: { text: 'x' }, workdir: '/w', allowQuestions: false });
    assert.equal(engine.requests[0]?.operatorQuestions, undefined);
    assert.equal(r.questions, undefined);
  });

  test('a task that does not declare it never gets it, even when the caller asks', async () => {
    const { engine, gateway } = setup({ output: { answer: 'x' }, questions: [q] });
    const r = await gateway.run({ task: 'reader', data: { text: 'x' }, workdir: '/w', allowQuestions: true });
    assert.equal(engine.requests[0]?.operatorQuestions, undefined);
    assert.equal(r.questions, undefined);
  });

  test("a task may reuse another task's prompt file", async () => {
    const seen: string[] = [];
    const ledger = new MemoryLedger();
    const gateway = new AgentGateway({
      engine: new FakeEngine({ output: { answer: 'hi' } }),
      ledger,
      tasks: TEST_TASKS,
      templates: (id) => {
        seen.push(id);
        return 'Task: process {{text}}.';
      },
    });
    assert.equal((await gateway.run({ task: 'shared', data: { text: 'x' } })).status, 'ok');
    assert.deepEqual(seen, ['echo']);
  });
});
