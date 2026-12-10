// system.retention (spec RNF2, RNF8; plan 002, RQ-11, RQ-12): daily removal of transcripts and
// audit events older than their retention. The only code that deletes audit events: it sets
// factory.retention = 'on' for its own transaction, which the append-only trigger requires.

import { recordAudit } from '../agent/audit.ts';
import type { RetentionDays } from '../agent/config.ts';
import type { Pool } from '../db/pool.ts';
import { purgeDeliveries } from '../github/webhook.ts';
import { purgeAuth } from '../http/auth/session.ts';

export const RETENTION_QUEUE = 'system.retention';
export const RETENTION_CRON = '30 3 * * *';

export interface PurgeResult {
  auditEvents: number;
  transcripts: number;
  webhookDeliveries: number;
  auth: number;
}

export async function runRetention(pool: Pool, days: RetentionDays): Promise<PurgeResult> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('factory.retention', 'on', true)");
    const audit = await c.query('DELETE FROM audit_events WHERE at < now() - make_interval(days => $1)', [days.audit]);
    const transcripts = await c.query('DELETE FROM agent_transcripts WHERE at < now() - make_interval(days => $1)', [days.transcripts]);
    await c.query("SELECT set_config('factory.retention', 'off', true)");
    const result = {
      auditEvents: audit.rowCount ?? 0,
      transcripts: transcripts.rowCount ?? 0,
      webhookDeliveries: await purgeDeliveries(c),
      // Expired sessions, stale OAuth states and old login failures (plan 006).
      auth: await purgeAuth(c),
    };
    await recordAudit(c, { actor: 'system', action: 'retention.purged', details: { ...result, retentionDays: days } });
    await c.query('COMMIT');
    return result;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}
