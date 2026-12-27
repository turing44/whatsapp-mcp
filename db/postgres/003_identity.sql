BEGIN;
CREATE SCHEMA wa_identity AUTHORIZATION wa_owner;
SET LOCAL ROLE wa_owner;
REVOKE ALL ON SCHEMA wa_identity FROM PUBLIC;
GRANT USAGE ON SCHEMA wa_identity TO wa_app;

CREATE TABLE wa_identity.users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) <= 254),
    is_admin boolean NOT NULL DEFAULT false,
    disabled_at timestamptz,
    password_hash text,
    google_subject text UNIQUE,
    totp_secret text,
    totp_last_step bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (password_hash IS NOT NULL OR google_subject IS NOT NULL)
);
CREATE TABLE wa_identity.invites (
    token bytea PRIMARY KEY,
    email text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) <= 254),
    is_admin boolean NOT NULL DEFAULT false,
    expires_at timestamptz NOT NULL
);
CREATE TABLE wa_identity.sessions (
    token bytea PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES wa_identity.users ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL
);
CREATE INDEX identity_sessions_user ON wa_identity.sessions(user_id);
CREATE TABLE wa_identity.google_flows (
    token bytea PRIMARY KEY,
    csrf_binding bytea NOT NULL,
    next_path text NOT NULL,
    pkce text NOT NULL,
    nonce text NOT NULL,
    invite_token bytea,
    link_user_id uuid REFERENCES wa_identity.users ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE TABLE wa_identity.mfa_challenges (
    token bytea PRIMARY KEY,
    csrf_binding bytea NOT NULL,
    next_path text NOT NULL,
    user_id uuid NOT NULL REFERENCES wa_identity.users ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE TABLE wa_identity.mfa_enrollments (
    session_token bytea PRIMARY KEY REFERENCES wa_identity.sessions(token) ON DELETE CASCADE,
    secret text NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE TABLE wa_identity.recovery_codes (
    user_id uuid NOT NULL REFERENCES wa_identity.users ON DELETE CASCADE,
    code bytea NOT NULL,
    PRIMARY KEY (user_id, code)
);
CREATE TABLE wa_identity.rate_limits (
    key bytea NOT NULL,
    period timestamptz NOT NULL,
    hits integer NOT NULL,
    PRIMARY KEY (key, period)
);

GRANT SELECT, INSERT ON wa_identity.users TO wa_app;
GRANT UPDATE (password_hash, google_subject, totp_secret, totp_last_step) ON wa_identity.users TO wa_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON wa_identity.invites, wa_identity.rate_limits TO wa_app;
GRANT SELECT, INSERT, DELETE ON wa_identity.sessions, wa_identity.google_flows,
    wa_identity.mfa_challenges, wa_identity.mfa_enrollments, wa_identity.recovery_codes TO wa_app;
COMMIT;
