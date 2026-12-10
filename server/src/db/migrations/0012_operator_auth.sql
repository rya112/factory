-- Plan 006, PR 1 (RQ-1 to RQ-5): login of the operator through the GitHub App, sessions, login
-- limits and the operator's real permission in each repository.

-- D-2: the GitHub account of FACTORY_OWNER, pinned by its numeric id at the first login. A later
-- login with the same name and another id (a renamed or deleted account taken over) is refused.
CREATE TABLE operator_identity (
  github_id bigint PRIMARY KEY CHECK (github_id > 0),
  login text NOT NULL UNIQUE CHECK (login = lower(login) AND login ~ '^[a-z0-9-]{1,39}$'),
  pinned_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- D-3: sessions. Only the SHA-256 of the session id is stored; the id lives only in the cookie.
CREATE TABLE sessions (
  id_hash bytea PRIMARY KEY CHECK (octet_length(id_hash) = 32),
  github_id bigint NOT NULL REFERENCES operator_identity (github_id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > created_at)
);
CREATE INDEX sessions_expires ON sessions (expires_at);

-- OAuth state of a login in progress (single use, 10 minutes): hash of the state, PKCE verifier.
CREATE TABLE oauth_states (
  state_hash bytea PRIMARY KEY CHECK (octet_length(state_hash) = 32),
  verifier text NOT NULL CHECK (verifier ~ '^[A-Za-z0-9_-]{43,128}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- RQ-4, D-11: failed logins, counted per client address over 15 minutes.
CREATE TABLE login_failures (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ip text NOT NULL,
  login text,
  reason text NOT NULL CHECK (reason ~ '^[a-z_]{1,40}$'),
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX login_failures_ip ON login_failures (ip, at);

-- RQ-5, D-4: the operator's permission in each enabled repository, refreshed by the worker
-- (installation token, which only the worker has). Older than 5 minutes counts as read.
CREATE TABLE operator_permissions (
  repository_id bigint PRIMARY KEY REFERENCES repositories (id) ON DELETE CASCADE,
  permission text NOT NULL CHECK (permission IN ('none', 'read', 'triage', 'write', 'maintain', 'admin')),
  checked_at timestamptz NOT NULL DEFAULT now()
);
