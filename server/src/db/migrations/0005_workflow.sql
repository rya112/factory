-- Issue workflow (plan 004, PR 1): state of each issue managed by the Factory, mirrored in the
-- factory:* labels on GitHub, plus the synchronized fields the prioritization needs. GitHub stays
-- the source of truth: every transition re-reads the issue there first (spec section 4, RQ-4).

ALTER TABLE github_issues
  -- Native issue type name (Bug, Feature, Task...), when the repository uses issue types.
  ADD COLUMN issue_type text,
  ADD COLUMN reactions integer NOT NULL DEFAULT 0 CHECK (reactions >= 0),
  ADD COLUMN comments integer NOT NULL DEFAULT 0 CHECK (comments >= 0);

-- When the operator last enabled the repository: only issues created after it are triaged
-- automatically (plan 004, D-3).
ALTER TABLE repositories ADD COLUMN enabled_at timestamptz;
UPDATE repositories SET enabled_at = COALESCE(protection_checked_at, now()) WHERE enabled;

CREATE TABLE issue_workflow (
  repository_id bigint NOT NULL,
  number integer NOT NULL,
  state text NOT NULL DEFAULT 'backlog' CHECK (state IN ('backlog', 'triage', 'needs_info', 'ready', 'rejected')),
  -- Type used by the triage, and where it came from (spec RF3).
  issue_type text CHECK (issue_type IN ('Bug', 'Feature', 'Task')),
  issue_type_source text CHECK (issue_type_source IN ('github', 'label', 'inferred')),
  -- Sensitive if any source says so; only a human clears it (decision 17).
  sensitive boolean NOT NULL DEFAULT false,
  sensitive_sources text[] NOT NULL DEFAULT '{}' CHECK (sensitive_sources <@ ARRAY['rule', 'ai', 'label']::text[]),
  sensitive_reasons text[] NOT NULL DEFAULT '{}',
  effort text CHECK (effort IN ('S', 'M', 'L')),
  areas text[] NOT NULL DEFAULT '{}',
  severity text CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  missing_fields text[] NOT NULL DEFAULT '{}',
  duplicate_of integer,
  last_triage_run_id uuid REFERENCES agent_runs (id) ON DELETE SET NULL,
  last_triage_prompt_version integer,
  last_triaged_at timestamptz,
  triage_count integer NOT NULL DEFAULT 0 CHECK (triage_count >= 0),
  -- Automatic re-triages after a Needs Info answer (plan 004, D-9: at most 3).
  auto_triage_count integer NOT NULL DEFAULT 0 CHECK (auto_triage_count >= 0),
  needs_info_at timestamptz,
  state_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, number),
  FOREIGN KEY (repository_id, number) REFERENCES github_issues (repository_id, number) ON DELETE CASCADE
);

CREATE INDEX issue_workflow_state ON issue_workflow (repository_id, state);
