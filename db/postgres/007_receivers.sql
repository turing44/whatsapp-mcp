BEGIN;
ALTER TABLE wa_control.links
  ADD COLUMN generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0),
  ADD COLUMN receiver_id uuid,
  ADD COLUMN receiver_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN consent_at timestamptz,
  ADD COLUMN notice_version integer,
  ADD CONSTRAINT consent_pair CHECK ((consent_at IS NULL) = (notice_version IS NULL));

-- Conservar la evidencia real. Si ya caducó el registro, el titular debe volver a aceptar.
UPDATE wa_control.links l SET consent_at=a.accepted, notice_version=1
FROM (
  SELECT profile, actor, min(at) AS accepted FROM wa_control.audit
  WHERE action='aceptar archivo' GROUP BY profile,actor
) a WHERE l.profile=a.profile AND l.owner_id=a.actor;
UPDATE wa_control.links SET enabled=false,revision=revision+1 WHERE consent_at IS NULL;
COMMIT;
