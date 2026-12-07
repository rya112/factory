// Agent configuration: budgets, retention and time zone (spec RNF8; plan 002, RQ-7, RQ-12).

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DEFAULTS, loadAgentConfig } from '../../src/agent/config.ts';
import { ConfigError } from '../../src/config/config.ts';

describe('agent config: RNF8 defaults and validation', () => {
  test('defaults from the spec', () => {
    const c = loadAgentConfig({ TZ: 'America/Sao_Paulo' });
    assert.deepEqual(c.budget, { repoDailyUsd: 20, globalMonthlyUsd: 300, timeZone: 'America/Sao_Paulo' });
    assert.deepEqual(c.retention, { audit: 365, transcripts: 90 });
    assert.equal(DEFAULTS.repoDailyUsd, 20);
  });

  test('values can be changed', () => {
    const c = loadAgentConfig({
      FACTORY_BUDGET_REPO_DAILY_USD: '5.5',
      FACTORY_BUDGET_GLOBAL_MONTHLY_USD: '50',
      FACTORY_RETENTION_AUDIT_DAYS: '730',
      FACTORY_RETENTION_TRANSCRIPT_DAYS: '30',
      TZ: 'UTC',
    });
    assert.deepEqual(c.budget, { repoDailyUsd: 5.5, globalMonthlyUsd: 50, timeZone: 'UTC' });
    assert.deepEqual(c.retention, { audit: 730, transcripts: 30 });
  });

  const invalid: [string, Record<string, string>][] = [
    ['zero budget', { FACTORY_BUDGET_REPO_DAILY_USD: '0' }],
    ['negative budget', { FACTORY_BUDGET_GLOBAL_MONTHLY_USD: '-1' }],
    ['non-numeric budget', { FACTORY_BUDGET_REPO_DAILY_USD: 'lots' }],
    ['audit retention below 30 days', { FACTORY_RETENTION_AUDIT_DAYS: '7' }],
    ['fractional retention', { FACTORY_RETENTION_TRANSCRIPT_DAYS: '1.5' }],
    ['unknown time zone', { TZ: 'Mars/Olympus' }],
  ];
  for (const [name, env] of invalid) {
    test(`refused: ${name}`, () => {
      assert.throws(() => loadAgentConfig(env), ConfigError);
    });
  }
});
