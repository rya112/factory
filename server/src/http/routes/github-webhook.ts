// POST /webhooks/github (plan 003, RQ-11, RQ-12). Registered only when GITHUB_WEBHOOK_SECRET is
// configured. GitHub sends no Origin, so the request guard exempts this one route from the
// Origin check (and only this path: buildApp refuses the flag elsewhere); the HMAC signature is
// the authentication, checked over the raw body before anything is parsed or written.

import type { FastifyInstance } from 'fastify';
import type { Pool } from '../../db/pool.ts';
import type { GitHubWebhookConfig } from '../../github/config.ts';
import {
  DELIVERY_ID,
  EVENT_NAME,
  GITHUB_WEBHOOK_PATH,
  normalize,
  recordDelivery,
  verifySignature,
  WEBHOOK_BODY_LIMIT,
} from '../../github/webhook.ts';

export async function registerGitHubWebhook(app: FastifyInstance, pool: Pool, config: GitHubWebhookConfig): Promise<void> {
  await app.register(async (scope) => {
    // Raw body for the HMAC; JSON is parsed only after the signature matches.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: WEBHOOK_BODY_LIMIT }, (_req, body, done) =>
      done(null, body),
    );

    scope.post(
      GITHUB_WEBHOOK_PATH,
      { config: { public: true, signedWebhook: true }, bodyLimit: WEBHOOK_BODY_LIMIT },
      async (req, reply) => {
        reply.header('cache-control', 'no-store');
        const raw = req.body as Buffer;
        const signature = req.headers['x-hub-signature-256'];
        if (!verifySignature(config.secret, raw, typeof signature === 'string' ? signature : undefined)) {
          req.log.warn({ reason: 'invalid_signature' }, 'github webhook refused');
          return reply.code(401).send({ error: 'invalid_signature' });
        }

        const deliveryId = req.headers['x-github-delivery'];
        const event = req.headers['x-github-event'];
        if (typeof deliveryId !== 'string' || !DELIVERY_ID.test(deliveryId) || typeof event !== 'string' || !EVENT_NAME.test(event)) {
          return reply.code(400).send({ error: 'invalid_delivery' });
        }
        let payload: unknown;
        try {
          payload = JSON.parse(raw.toString('utf8'));
        } catch {
          return reply.code(400).send({ error: 'invalid_json' });
        }

        const delivery = normalize(deliveryId, event, payload);
        const fresh = await recordDelivery(pool, delivery);
        req.log.info({ event, action: delivery.action, delivery: deliveryId, duplicate: !fresh }, 'github webhook');
        return reply.code(202).send({ status: fresh ? 'accepted' : 'duplicate' });
      },
    );
  });
}
