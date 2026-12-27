BEGIN;

ALTER TABLE wa_identity.users ADD COLUMN oauth_reset_at timestamptz;
GRANT UPDATE (oauth_reset_at) ON wa_identity.users TO wa_app;

CREATE TABLE wa_control.oauth_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor uuid NOT NULL REFERENCES wa_identity.users(id) ON DELETE CASCADE,
  client_id text NOT NULL,
  profile text NOT NULL REFERENCES wa_control.links(profile) ON DELETE CASCADE,
  revision integer NOT NULL,
  redirect_uri text NOT NULL,
  scopes text[] NOT NULL CHECK (scopes IN (ARRAY['whatsapp.read'], ARRAY['whatsapp.read','offline_access'])),
  granted_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > granted_at),
  revoked_at timestamptz
);
CREATE UNIQUE INDEX oauth_grants_authorization ON wa_control.oauth_grants(actor,client_id,profile)
  WHERE revoked_at IS NULL;
CREATE INDEX oauth_grants_profile ON wa_control.oauth_grants(profile) WHERE revoked_at IS NULL;

CREATE TABLE wa_control.oauth_client_revocations (
  actor uuid NOT NULL REFERENCES wa_identity.users(id) ON DELETE CASCADE,
  client_id text NOT NULL,
  revoked_at timestamptz NOT NULL,
  PRIMARY KEY (actor,client_id)
);

-- Las credenciales anteriores no identifican los permisos aceptados por su titular.
DELETE FROM wa_control.oauth WHERE kind <> 'client';
ALTER TABLE wa_control.oauth
  ADD COLUMN issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ADD COLUMN ticket_actor uuid REFERENCES wa_identity.users(id) ON DELETE CASCADE,
  ADD COLUMN grant_id uuid REFERENCES wa_control.oauth_grants(id) ON DELETE CASCADE,
  ADD COLUMN spent_at timestamptz,
  ADD CHECK (kind IN ('client','ticket','code','refresh','access')),
  ADD CHECK ((grant_id IS NOT NULL) = (kind IN ('code','refresh','access'))),
  ADD CHECK (ticket_actor IS NULL OR kind = 'ticket'),
  ADD CHECK (spent_at IS NULL OR kind = 'refresh');
CREATE INDEX oauth_ticket_actor ON wa_control.oauth(ticket_actor) WHERE ticket_actor IS NOT NULL;
CREATE INDEX oauth_credential_grant ON wa_control.oauth(grant_id) WHERE grant_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON wa_control.oauth_grants, wa_control.oauth_client_revocations TO wa_app;

CREATE FUNCTION wa_control.revoke_profile_grants() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE wa_control.oauth_grants SET revoked_at=clock_timestamp()
    WHERE profile=NEW.profile AND revoked_at IS NULL;
  RETURN NEW;
END;
$$;
CREATE TRIGGER revoke_profile_grants AFTER UPDATE OF revision ON wa_control.links
  FOR EACH ROW WHEN (OLD.revision IS DISTINCT FROM NEW.revision)
  EXECUTE FUNCTION wa_control.revoke_profile_grants();

COMMIT;
