-- Plan 005, PR 3 (RQ-18 to RQ-20, issues #30 and #31): review rounds of gate 2.
--
-- A trusted reviewer's "changes requested" on the latest version the Factory wrote asks for a new
-- round: the plan task runs again with the current plan and the review, and the Factory commits
-- the new version to the same pull request. At most 3 rounds; after that, and whenever the pull
-- request changed outside the Factory, only a human goes on (needs_human).

ALTER TABLE plans DROP CONSTRAINT plans_needs_human_reason_check;
ALTER TABLE plans ADD CONSTRAINT plans_needs_human_reason_check
  CHECK (needs_human_reason IN (
    'merged_by_other', 'unexpected_files', 'pr_mismatch', 'plan_file_missing', 'gate_failures',
    -- PR 3: a fourth round was requested; the plan file was edited outside the Factory before a
    -- round; the revision kept failing.
    'max_rounds', 'edited_in_pr', 'revision_failed'
  ));

-- When gate 2 last read the open pull request (reviews, files, head).
ALTER TABLE plans ADD COLUMN pr_checked_at timestamptz;
-- Highest review id already read: older reviews are never considered again.
ALTER TABLE plans ADD COLUMN last_review_id bigint CHECK (last_review_id > 0);
-- Head commit of the plan branch last seen; differs from head_sha when someone else committed.
ALTER TABLE plans ADD COLUMN seen_head_sha text CHECK (seen_head_sha ~ '^[0-9a-f]{40}$');
-- The review that asked for the next round, while the round is pending.
ALTER TABLE plans ADD COLUMN revision_review_id bigint CHECK (revision_review_id > 0);
ALTER TABLE plans ADD COLUMN revision_requested_at timestamptz;
ALTER TABLE plans ADD COLUMN revision_failures integer NOT NULL DEFAULT 0 CHECK (revision_failures >= 0);
ALTER TABLE plans ADD COLUMN last_revision_attempt_at timestamptz;

CREATE INDEX plans_revision ON plans (repository_id) WHERE state = 'open' AND revision_review_id IS NOT NULL;
