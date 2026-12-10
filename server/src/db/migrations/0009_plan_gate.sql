-- Gate 2 hardening (plan 005, review of PR 1): why a plan waits for the operator, and how many
-- times in a row the gate failed on it (after a few, it stops retrying and waits for the operator
-- instead of recording the same failure every 5 minutes).
ALTER TABLE plans ADD COLUMN needs_human_reason text
  CHECK (needs_human_reason IN ('merged_by_other', 'unexpected_files', 'pr_mismatch', 'plan_file_missing', 'gate_failures'));
ALTER TABLE plans ADD COLUMN gate_failures integer NOT NULL DEFAULT 0 CHECK (gate_failures >= 0);
