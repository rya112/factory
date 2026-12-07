// GitHub webhook (spec RNF1, RF9; plan 003, RQ-11, RQ-12). Optional: polling stays the source of
// truth for new data, the webhook only makes it arrive sooner.
//
// The API verifies the HMAC signature over the raw body BEFORE anything is written, then records
// only the delivery metadata (event, action, ids) in github_webhook_deliveries, which acts as the
// queue: the worker consumes pending deliveries and triggers a poll of the repository or a
// discovery. The payload content (titles, bodies, comments) is never stored (D-5).

import { createHmac, timingSafeEqual } from 'node:crypto';
import type pino from 'pino';
import type { Queryable } from '../agent/audit.ts';
import type { Pool } from '../db/pool.ts';
import type { GitHubClient } from './client.ts';
import { discover, type RepositoryRow } from './repos.ts';
import { pollRepository } from './sync.ts';

export const GITHUB_WEBHOOK_PATH = '/webhooks/github';
/** Largest accepted payload (RQ-11). GitHub caps payloads at 25 MB; the events used here are far smaller. */
export const WEBHOOK_BODY_LIMIT = 1024 * 1024;

const SIGNATURE = /^sha256=([0-9a-f]{64})$/;
export const DELIVERY_ID = /^[A-Za-z0-9-]{1,64}$/;
export const EVENT_NAME = /^[a-z_]{1,64}$/;

/** Constant-time check of X-Hub-Signature-256 against the raw body. */
export function verifySignature(secret: string, rawBody: Buffer, header: string | undefined): boolean {
  const m = SIGNATURE.exec(header ?? '');
  if (!m) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const given = Buffer.from(m[1] as string, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Events that change issues or PRs of a repository: the worker polls that repository. */
const REPOSITORY_EVENTS = new Set(['issues', 'issue_comment', 'label', 'pull_request', 'pull_request_review', 'milestone']);
/** Events that change what the App can reach: the worker runs a discovery. */
const INSTALLATION_EVENTS = new Set(['installation', 'installation_repositories', 'repository']);

export interface WebhookDelivery {
  deliveryId: string;
  event: string;
  action: string | null;
  installationId: number | null;
  repositoryGithubId: number | null;
}

function positiveInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
}

/** Keeps only the metadata of a delivery; everything else in the payload is dropped here. */
export function normalize(deliveryId: string, event: string, payload: unknown): WebhookDelivery {
  const p = (payload && typeof payload === 'object' ? payload : {}) as {
    action?: unknown;
    installation?: { id?: unknown };
    repository?: { id?: unknown };
  };
  const action = typeof p.action === 'string' && /^[a-z_]{1,64}$/.test(p.action) ? p.action : null;
  return {
    deliveryId,
    event,
    action,
    installationId: positiveInt(p.installation?.id),
    repositoryGithubId: positiveInt(p.repository?.id),
  };
}

/** Records a verified delivery. Returns false when it was already received (redelivery). */
export async function recordDelivery(pool: Pool, d: WebhookDelivery): Promise<boolean> {
  const r = await pool.query(
    `INSERT INTO github_webhook_deliveries (delivery_id, event, action, installation_id, repository_github_id)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (delivery_id) DO NOTHING`,
    [d.deliveryId, d.event, d.action, d.installationId, d.repositoryGithubId],
  );
  return r.rowCount === 1;
}

export interface WebhookProcessResult {
  deliveries: number;
  polled: string[];
  discovered: boolean;
  ignored: number;
}

/** Pending deliveries older than this are given up (marked expired). */
export const PENDING_EXPIRY_SECONDS = 3600;

/** Most deliveries handled per run; the rest stay pending for the next run. */
export const MAX_DELIVERIES_PER_RUN = 500;

/**
 * Worker side: consumes pending deliveries. Several deliveries for one repository become one poll;
 * any installation change becomes one discovery. A delivery is marked processed only after its
 * action succeeded, so a failure leaves it pending for the next run.
 */
export async function processDeliveries(pool: Pool, client: GitHubClient, log: pino.Logger): Promise<WebhookProcessResult> {
  // A delivery that keeps failing does not stay pending forever: polling and the hourly
  // reconciliation cover whatever it was about.
  await pool.query(
    `UPDATE github_webhook_deliveries SET processed_at = now(), result = 'expired'
     WHERE processed_at IS NULL AND received_at < now() - make_interval(secs => $1)`,
    [PENDING_EXPIRY_SECONDS],
  );
  const pending = (
    await pool.query<{ delivery_id: string; event: string; repository_github_id: string | null }>(
      `SELECT delivery_id, event, repository_github_id FROM github_webhook_deliveries
       WHERE processed_at IS NULL ORDER BY received_at LIMIT $1`,
      [MAX_DELIVERIES_PER_RUN],
    )
  ).rows;
  const result: WebhookProcessResult = { deliveries: pending.length, polled: [], discovered: false, ignored: 0 };
  if (pending.length === 0) return result;

  const done = async (ids: string[], outcome: string) => {
    if (ids.length === 0) return;
    await pool.query('UPDATE github_webhook_deliveries SET processed_at = now(), result = $2 WHERE delivery_id = ANY($1::text[])', [
      ids,
      outcome,
    ]);
  };

  const installationIds = pending.filter((d) => INSTALLATION_EVENTS.has(d.event)).map((d) => d.delivery_id);
  if (installationIds.length) {
    await discover(pool, client);
    result.discovered = true;
    await done(installationIds, 'discover');
  }

  const byRepo = new Map<string, string[]>();
  const ignored: string[] = [];
  for (const d of pending) {
    if (INSTALLATION_EVENTS.has(d.event)) continue;
    if (REPOSITORY_EVENTS.has(d.event) && d.repository_github_id !== null) {
      byRepo.set(d.repository_github_id, [...(byRepo.get(d.repository_github_id) ?? []), d.delivery_id]);
    } else {
      ignored.push(d.delivery_id);
    }
  }

  for (const [githubId, ids] of byRepo) {
    const repo = (
      await pool.query<RepositoryRow>('SELECT * FROM repositories WHERE github_id = $1 AND enabled AND accessible AND NOT archived', [
        githubId,
      ])
    ).rows[0];
    if (!repo) {
      // Not enabled (or unknown): nothing to synchronize, by design (D-4).
      ignored.push(...ids);
      continue;
    }
    try {
      await pollRepository(pool, client, repo);
      result.polled.push(`${repo.owner}/${repo.name}`);
      await done(ids, 'poll');
    } catch (err) {
      log.warn({ repo: `${repo.owner}/${repo.name}`, err: (err as Error).message }, 'github webhook: poll failed, will retry');
    }
  }

  result.ignored = ignored.length;
  await done(ignored, 'ignored');
  return result;
}

/** Processed deliveries are kept this long (troubleshooting), then removed by the retention job. */
export const DELIVERY_RETENTION_DAYS = 30;

export async function purgeDeliveries(db: Queryable): Promise<number> {
  const r = await db.query(
    'DELETE FROM github_webhook_deliveries WHERE processed_at IS NOT NULL AND processed_at < now() - make_interval(days => $1)',
    [DELIVERY_RETENTION_DAYS],
  );
  return r.rowCount ?? 0;
}
