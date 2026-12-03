// GET /healthz: public liveness + database check. Reveals nothing beyond ok/not ok.

import type { FastifyInstance } from 'fastify';
import type { Pool } from '../../db/pool.ts';

export function registerHealth(app: FastifyInstance, pool: Pool): void {
  app.get('/healthz', { config: { public: true } }, async (_req, reply) => {
    try {
      await pool.query('SELECT 1');
      return reply.header('cache-control', 'no-store').send({ status: 'ok' });
    } catch {
      return reply.code(503).header('cache-control', 'no-store').send({ status: 'unavailable' });
    }
  });
}
