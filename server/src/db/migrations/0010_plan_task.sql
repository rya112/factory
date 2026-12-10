-- The plan task and questions to the operator (plan 005, PR 2: RQ-9, RQ-13 to RQ-15, D-5 to D-9).

-- Planning trigger (D-7): gate 1 (`issues ready`, unless --no-plan) or `plans start` asks for a plan.
-- Issues that were already ready before this stage have no request and are never planned automatically.
ALTER TABLE issue_workflow
  ADD COLUMN plan_requested_at timestamptz,
  ADD COLUMN plan_failures integer NOT NULL DEFAULT 0 CHECK (plan_failures >= 0),
  ADD COLUMN last_plan_attempt_at timestamptz;

-- One plan run at a time per plan (worker or command line), like the triage lease; rounds of questions.
ALTER TABLE plans
  ADD COLUMN lease_until timestamptz,
  ADD COLUMN lease_token uuid,
  ADD COLUMN question_rounds integer NOT NULL DEFAULT 0 CHECK (question_rounds >= 0);

-- Language of the plans of a repository (RNF4, D-9).
ALTER TABLE repository_settings
  ADD COLUMN plan_language text NOT NULL DEFAULT 'en' CHECK (plan_language IN ('en', 'pt-BR'));

-- Questions of the plan task to the operator (ask_operator, D-5, D-6). Answered only by the operator,
-- from the command line; the answer is data for the next run, never an instruction or an approval.
CREATE TABLE operator_questions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  plan_id bigint NOT NULL REFERENCES plans (id) ON DELETE CASCADE,
  repository_id bigint NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
  number integer NOT NULL CHECK (number > 0),
  run_id uuid REFERENCES agent_runs (id) ON DELETE SET NULL,
  round integer NOT NULL CHECK (round >= 1),
  question text NOT NULL CHECK (length(question) BETWEEN 1 AND 500),
  why text NOT NULL CHECK (length(why) <= 300),
  options text[] NOT NULL DEFAULT '{}' CHECK (cardinality(options) <= 4),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'answered', 'expired', 'cancelled')),
  asked_at timestamptz NOT NULL DEFAULT now(),
  remind_at timestamptz NOT NULL,
  deadline_at timestamptz NOT NULL,
  reminded_at timestamptz,
  answered_at timestamptz,
  answer text CHECK (length(answer) BETWEEN 1 AND 4000),
  CHECK ((state = 'answered') = (answer IS NOT NULL AND answered_at IS NOT NULL))
);

CREATE INDEX operator_questions_pending ON operator_questions (deadline_at) WHERE state = 'pending';
CREATE INDEX operator_questions_plan ON operator_questions (plan_id);
