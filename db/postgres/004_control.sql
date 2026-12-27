BEGIN;
CREATE SCHEMA wa_control;
CREATE TABLE wa_control.links (
  profile text PRIMARY KEY CHECK (profile ~ '^[a-z][a-z0-9-]{0,23}$'),
  owner_id uuid NOT NULL REFERENCES wa_identity.users(id),
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 48),
  phone_hash text UNIQUE,
  enabled boolean NOT NULL DEFAULT true,
  linked boolean NOT NULL DEFAULT false,
  retention integer NOT NULL DEFAULT 90 CHECK (retention BETWEEN 1 AND 3650),
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  linked_at timestamptz,
  UNIQUE (owner_id,label)
);
CREATE TABLE wa_control.oauth (
  kind text NOT NULL, digest text NOT NULL, payload jsonb NOT NULL,
  expires timestamptz NOT NULL, PRIMARY KEY(kind,digest)
);
CREATE INDEX oauth_expiry ON wa_control.oauth(expires);
CREATE TABLE wa_control.audit (
  at timestamptz NOT NULL DEFAULT now(), actor uuid, profile text, action text NOT NULL
);
CREATE INDEX audit_at ON wa_control.audit(at);
GRANT USAGE ON SCHEMA wa_control TO wa_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON wa_control.links,wa_control.oauth TO wa_app;
GRANT INSERT,SELECT,DELETE ON wa_control.audit TO wa_app;
COMMIT;
