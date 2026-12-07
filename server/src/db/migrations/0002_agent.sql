-- AgentGateway records (plan 002, PR 2): runs with budget reservation, append-only audit,
-- masked transcripts. Spec RNF1, RNF2, RNF8; decision 29.

CREATE TABLE agent_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task text NOT NULL,
  prompt_version integer,
  model text,
  level text CHECK (level IN ('none', 'read', 'write')),
  repo text,
  subject text,
  status text NOT NULL CHECK (status IN (
    'running', 'abandoned',
    'ok', 'invalid_output', 'max_turns', 'error',
    'budget_exceeded', 'not_configured', 'write_level_unavailable', 'invalid_input', 'unknown_task'
  )),
  -- Task ceiling reserved against the period budgets while the run is running or abandoned.
  ceiling_usd numeric(12, 6) NOT NULL DEFAULT 0 CHECK (ceiling_usd >= 0),
  -- Real cost reported by the SDK (an estimate, not the invoice; plan risk R-3).
  cost_usd numeric(12, 6) CHECK (cost_usd >= 0),
  input_tokens bigint,
  output_tokens bigint,
  cache_read_tokens bigint,
  cache_creation_tokens bigint,
  turns integer,
  duration_ms integer,
  error text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE INDEX agent_runs_started_at ON agent_runs (started_at);
CREATE INDEX agent_runs_repo_started_at ON agent_runs (repo, started_at);
CREATE INDEX agent_runs_running ON agent_runs (started_at) WHERE status = 'running';

-- Append-only: the application never changes or removes audit events. UPDATE and TRUNCATE are
-- always refused; DELETE only inside a transaction that set factory.retention = 'on', which only
-- the retention job does.
CREATE TABLE audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL CHECK (actor IN ('agent', 'system', 'operator')),
  action text NOT NULL,
  repo text,
  subject text,
  run_id uuid REFERENCES agent_runs (id),
  details jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX audit_events_at ON audit_events (at);
CREATE INDEX audit_events_run_id ON audit_events (run_id);

CREATE FUNCTION audit_events_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('factory.retention', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'audit_events is append-only (% refused)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER audit_events_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();

CREATE TRIGGER audit_events_no_truncate
  BEFORE TRUNCATE ON audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION audit_events_append_only();

-- Masked SDK messages of each run, in order (id). Removed by the retention job.
CREATE TABLE agent_transcripts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES agent_runs (id) ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL,
  content jsonb NOT NULL
);

CREATE INDEX agent_transcripts_run_id ON agent_transcripts (run_id, id);
CREATE INDEX agent_transcripts_at ON agent_transcripts (at);
