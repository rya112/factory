-- GitHub App and synchronization (plan 003, PR 1). The Factory keeps auxiliary state only: the
-- GitHub stays the source of truth (spec 2.3), and issue bodies are not stored (D-5).

CREATE TABLE github_installations (
  id bigint PRIMARY KEY,                -- installation id on GitHub
  account_login text NOT NULL,
  account_type text NOT NULL,
  suspended boolean NOT NULL DEFAULT false,
  -- false when the installation disappeared from the App (uninstalled).
  active boolean NOT NULL DEFAULT true,
  discovered_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE repositories (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  github_id bigint NOT NULL UNIQUE,
  installation_id bigint NOT NULL REFERENCES github_installations (id),
  owner text NOT NULL,
  name text NOT NULL,
  default_branch text NOT NULL,
  private boolean NOT NULL,
  archived boolean NOT NULL DEFAULT false,
  -- false when the installation no longer grants access to the repository.
  accessible boolean NOT NULL DEFAULT true,
  -- Synchronized only when the operator enabled it (D-4).
  enabled boolean NOT NULL DEFAULT false,
  -- How the default branch is protected (D-6): pull_request = a rule requires PRs;
  -- protected_unverified = classic protection whose details the App cannot read; none.
  default_branch_protection text CHECK (default_branch_protection IN ('pull_request', 'protected_unverified', 'none')),
  protection_checked_at timestamptz,
  poll_etag text,
  -- Most recent GitHub updated_at already synchronized.
  poll_cursor timestamptz,
  last_polled_at timestamptz,
  last_poll_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner, name)
);

CREATE INDEX repositories_enabled ON repositories (last_polled_at) WHERE enabled AND accessible;

CREATE TABLE github_issues (
  repository_id bigint NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
  number integer NOT NULL,
  github_id bigint NOT NULL,
  node_id text NOT NULL,
  is_pull_request boolean NOT NULL,
  title text NOT NULL,
  state text NOT NULL CHECK (state IN ('open', 'closed')),
  labels text[] NOT NULL DEFAULT '{}',
  author_login text,
  author_type text,
  author_association text,
  body_sha256 text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  closed_at timestamptz,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, number)
);

CREATE INDEX github_issues_open ON github_issues (repository_id, updated_at) WHERE state = 'open';
