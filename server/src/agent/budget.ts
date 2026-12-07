// Budget check before a run starts (spec RNF1, RNF8; plan 002, RQ-7).
//
// Spend of a period = finished runs at their real cost + running/abandoned runs at their reserved
// ceiling (or the real cost, if it is already higher). Periods follow the instance time zone.
// The check and the insertion of the new run happen in one transaction under an advisory lock, so
// concurrent runs cannot all see the same balance (plan risk R-5: the lock lasts milliseconds).

import type pg from 'pg';
import type { BudgetLimits } from './config.ts';

export const BUDGET_LOCK_ID = 7_244_002;

export interface PeriodSpend {
  repoDayUsd: number;
  globalMonthUsd: number;
}

export type BudgetDecision = { ok: true } | { ok: false; reason: string };

export async function periodSpend(client: pg.PoolClient, repo: string | undefined, timeZone: string): Promise<PeriodSpend> {
  const r = await client.query<{ repo_day: string; global_month: string }>(
    `WITH bounds AS (
       SELECT date_trunc('day', now() AT TIME ZONE $2) AT TIME ZONE $2 AS day_start,
              date_trunc('month', now() AT TIME ZONE $2) AT TIME ZONE $2 AS month_start
     ),
     runs AS (
       SELECT r.repo, r.started_at,
              CASE WHEN r.status IN ('running', 'abandoned') THEN greatest(r.ceiling_usd, coalesce(r.cost_usd, 0))
                   ELSE coalesce(r.cost_usd, 0) END AS spend
       FROM agent_runs r, bounds b
       WHERE r.started_at >= least(b.day_start, b.month_start)
     )
     SELECT coalesce(sum(spend) FILTER (WHERE $1::text IS NOT NULL AND repo = $1 AND started_at >= b.day_start), 0)::text AS repo_day,
            coalesce(sum(spend) FILTER (WHERE started_at >= b.month_start), 0)::text AS global_month
     FROM runs, bounds b`,
    [repo ?? null, timeZone],
  );
  const row = r.rows[0];
  return { repoDayUsd: Number(row?.repo_day ?? 0), globalMonthUsd: Number(row?.global_month ?? 0) };
}

/** Pure decision: would a run with this ceiling fit in both budgets? */
export function decide(spend: PeriodSpend, ceilingUsd: number, limits: BudgetLimits, repo: string | undefined): BudgetDecision {
  const eps = 1e-9;
  if (repo && spend.repoDayUsd + ceilingUsd > limits.repoDailyUsd + eps) {
    return {
      ok: false,
      reason: `repository daily budget: spent ${fmt(spend.repoDayUsd)} + ceiling ${fmt(ceilingUsd)} > limit ${fmt(limits.repoDailyUsd)}`,
    };
  }
  if (spend.globalMonthUsd + ceilingUsd > limits.globalMonthlyUsd + eps) {
    return {
      ok: false,
      reason: `global monthly budget: spent ${fmt(spend.globalMonthUsd)} + ceiling ${fmt(ceilingUsd)} > limit ${fmt(limits.globalMonthlyUsd)}`,
    };
  }
  return { ok: true };
}

function fmt(usd: number): string {
  return `US$ ${usd.toFixed(4)}`;
}
