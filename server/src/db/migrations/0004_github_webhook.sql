-- GitHub webhook, reconciliation and quota (plan 003, PR 2).
--
-- Webhook deliveries are a queue: the API inserts a verified delivery, the worker processes it.
-- Only metadata is kept (event, action, ids), never the payload content (D-5). The primary key
-- deduplicates redeliveries (RQ-11).

CREATE TABLE github_webhook_deliveries (
  delivery_id text PRIMARY KEY CHECK (delivery_id ~ '^[A-Za-z0-9-]{1,64}$'),
  event text NOT NULL,
  action text,
  installation_id bigint,
  repository_github_id bigint,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  -- What the worker did: poll, discover or ignored.
  result text
);

CREATE INDEX github_webhook_deliveries_pending ON github_webhook_deliveries (received_at) WHERE processed_at IS NULL;

ALTER TABLE repositories
  ADD COLUMN last_reconciled_at timestamptz,
  ADD COLUMN last_reconcile_error text;
