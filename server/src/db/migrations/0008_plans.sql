-- Plans and gate 2 (plan 005, PR 1; spec RF4). An issue at ready gets a plan: a document committed
-- on a branch factory/plan-<N>-<slug>, in a pull request to the default branch. The human approves
-- the plan by merging that PR (gate 2); the Factory never merges.

-- New workflow states (RQ-1).
ALTER TABLE issue_workflow DROP CONSTRAINT issue_workflow_state_check;
ALTER TABLE issue_workflow ADD CONSTRAINT issue_workflow_state_check
  CHECK (state IN ('backlog', 'triage', 'needs_info', 'ready', 'planning', 'plan_review', 'plan_approved', 'rejected'));

CREATE TABLE plans (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repository_id bigint NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
  number integer NOT NULL CHECK (number > 0),
  -- 1 for the first plan of the issue; a plan closed without merge and started again is a new version.
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  -- drafting: being written; waiting_operator: the model asked the operator something; open: PR
  -- open (plan_review); approved: PR merged by a human; closed: PR closed without merge or plan
  -- abandoned; superseded: replaced by a newer version.
  state text NOT NULL DEFAULT 'drafting'
    CHECK (state IN ('drafting', 'waiting_operator', 'open', 'approved', 'closed', 'superseded')),
  -- The only names the Factory writes (the client validates them again before any request).
  branch text NOT NULL CHECK (branch ~ '^factory/plan-[1-9][0-9]{0,9}-[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  path text NOT NULL CHECK (path ~ '^docs/plans/[1-9][0-9]{0,9}-[a-z0-9][a-z0-9-]{1,38}[a-z0-9]\.md$'),
  pr_number integer CHECK (pr_number > 0),
  pr_url text,
  -- Default-branch commit the plan branch started from, last commit and blob the Factory wrote.
  base_branch text,
  base_sha text CHECK (base_sha ~ '^[0-9a-f]{40}$'),
  head_sha text CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  blob_sha text CHECK (blob_sha ~ '^[0-9a-f]{40}$'),
  -- Review rounds done by the Factory (PR 3) and whether only a human can go on.
  rounds integer NOT NULL DEFAULT 0 CHECK (rounds >= 0),
  needs_human boolean NOT NULL DEFAULT false,
  last_run_id uuid REFERENCES agent_runs (id) ON DELETE SET NULL,
  -- Gate 2: the merge commit and the blob of the plan as approved (it may differ from blob_sha if a
  -- human edited the plan in the PR).
  merge_commit_sha text CHECK (merge_commit_sha ~ '^[0-9a-f]{40}$'),
  approved_blob_sha text CHECK (approved_blob_sha ~ '^[0-9a-f]{40}$'),
  merged_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  FOREIGN KEY (repository_id, number) REFERENCES github_issues (repository_id, number) ON DELETE CASCADE,
  CHECK ((state = 'open') <= (pr_number IS NOT NULL)),
  CHECK ((state = 'approved') <= (merge_commit_sha IS NOT NULL AND pr_number IS NOT NULL))
);

-- At most one live plan per issue; one row per version.
CREATE UNIQUE INDEX plans_live ON plans (repository_id, number) WHERE state IN ('drafting', 'waiting_operator', 'open');
CREATE UNIQUE INDEX plans_version ON plans (repository_id, number, version);
CREATE UNIQUE INDEX plans_pr ON plans (repository_id, pr_number) WHERE pr_number IS NOT NULL;
CREATE INDEX plans_open ON plans (repository_id) WHERE state = 'open';
