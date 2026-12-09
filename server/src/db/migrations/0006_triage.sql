-- Triage runs (plan 004, PR 2). A lease per issue keeps the worker and the command line from
-- triaging the same issue at the same time; the attempt time and failure count keep a failing
-- issue from being retried every minute.

ALTER TABLE issue_workflow
  ADD COLUMN triage_lease_until timestamptz,
  -- Token of the current lease: only its holder releases it (an expired lease taken over by
  -- another run is not released by the first one).
  ADD COLUMN triage_lease_token uuid,
  ADD COLUMN last_triage_attempt_at timestamptz,
  ADD COLUMN triage_failures integer NOT NULL DEFAULT 0 CHECK (triage_failures >= 0),
  -- Short summary of the last triage, for the operator (never published).
  ADD COLUMN triage_summary text CHECK (length(triage_summary) <= 500),
  ADD COLUMN possibly_fixed_by text CHECK (length(possibly_fixed_by) <= 200);

CREATE INDEX issue_workflow_needs_info ON issue_workflow (repository_id, needs_info_at) WHERE state = 'needs_info';
