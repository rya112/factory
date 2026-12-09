-- Daily prioritization (plan 004, PR 3; spec RF2, RNF8). The score is computed in code (D-1); the
-- full order and the reason of every criterion stay here, GitHub only gets the P0-P3 band label.

-- Per-repository settings (spec RF2: automatic reordering can be turned off).
CREATE TABLE repository_settings (
  repository_id bigint PRIMARY KEY REFERENCES repositories (id) ON DELETE CASCADE,
  -- On: the daily run applies the bands. Off: it only records a suggestion until the operator confirms.
  auto_reorder boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Day (in the instance TZ) of the last daily run: a restart never repeats it (RQ-20).
ALTER TABLE repositories ADD COLUMN last_prioritized_on date;

CREATE TABLE priority_runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repository_id bigint NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
  trigger text NOT NULL CHECK (trigger IN ('daily', 'manual')),
  -- applied = bands written to GitHub; suggested = auto_reorder off and not confirmed.
  mode text NOT NULL CHECK (mode IN ('applied', 'suggested')),
  -- Where blocking came from: native dependencies and sub-issues, sub-issues only, or nothing
  -- (the repository or the API does not have the feature; the criterion is skipped and recorded).
  blocking_source text NOT NULL CHECK (blocking_source IN ('dependencies_and_sub_issues', 'sub_issues', 'none')),
  issues integer NOT NULL DEFAULT 0 CHECK (issues >= 0),
  blocked integer NOT NULL DEFAULT 0 CHECK (blocked >= 0),
  stalled integer NOT NULL DEFAULT 0 CHECK (stalled >= 0),
  labels_changed integer NOT NULL DEFAULT 0 CHECK (labels_changed >= 0),
  -- Band changes not written (quota below the reserve or a transition cancelled): next run retries.
  labels_pending integer NOT NULL DEFAULT 0 CHECK (labels_pending >= 0),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE INDEX priority_runs_repository ON priority_runs (repository_id, started_at DESC);

-- One row per issue per run: score, band, rank and the reason of each criterion (transparent score).
CREATE TABLE priority_scores (
  run_id bigint NOT NULL REFERENCES priority_runs (id) ON DELETE CASCADE,
  repository_id bigint NOT NULL,
  number integer NOT NULL,
  score smallint NOT NULL CHECK (score BETWEEN 0 AND 100),
  band text NOT NULL CHECK (band IN ('p0', 'p1', 'p2', 'p3')),
  -- NULL for blocked issues: they stay out of the order.
  rank integer CHECK (rank >= 1),
  blocked boolean NOT NULL DEFAULT false,
  blocked_reasons text[] NOT NULL DEFAULT '{}',
  stalled boolean NOT NULL DEFAULT false,
  -- {"severity": {"points": 24, "max": 30, "reason": "..."}, "impact": {...}, ...}
  components jsonb NOT NULL,
  PRIMARY KEY (run_id, number)
);

-- Applied prioritization of each issue (the last 'applied' run). Never touches the state (RQ-23).
ALTER TABLE issue_workflow
  ADD COLUMN priority_score smallint CHECK (priority_score BETWEEN 0 AND 100),
  ADD COLUMN priority_rank integer CHECK (priority_rank >= 1),
  -- Band shown by the factory:pN label on GitHub, as last written or confirmed by the Factory.
  ADD COLUMN priority_band text CHECK (priority_band IN ('p0', 'p1', 'p2', 'p3')),
  ADD COLUMN priority_blocked boolean NOT NULL DEFAULT false,
  ADD COLUMN priority_stalled boolean NOT NULL DEFAULT false,
  ADD COLUMN prioritized_at timestamptz;

-- The queue by state and age (issue #15).
CREATE INDEX issue_workflow_state_changed ON issue_workflow (state, state_changed_at);
