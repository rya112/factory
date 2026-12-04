// GET /healthz: public liveness + database check. Reveals nothing beyond ok/not ok.

import type { FastifyInstance } from 'fastify';
import type { Pool } from '../../db/pool.ts';

/** The container health check calls every 10 s; this leaves room for monitoring and nothing else. */
export const HEALTH_LIMIT_PER_MINUTE = 60;

export function registerHealth(app: FastifyInstance, pool: Pool): void {
  app.get(
    '/healthz',
    { config: { public: true, rateLimit: { max: HEALTH_LIMIT_PER_MINUTE, timeWindow: '1 minute' } } },
    async (_req, reply) => {
      try {
        await pool.query('SELECT 1');
        return reply.header('cache-control', 'no-store').send({ status: 'ok' });
      } catch {
        return reply.code(503).header('cache-control', 'no-store').send({ status: 'unavailable' });
      }
    },
  );
}
