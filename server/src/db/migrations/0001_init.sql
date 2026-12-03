-- Base schema. pg-boss manages its own schema ("pgboss"); see worker.ts.

CREATE TABLE system_heartbeat (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  last_run_at timestamptz NOT NULL,
  runs bigint NOT NULL DEFAULT 1
);
