BEGIN;
CREATE TEMP TABLE restore_manifest (value jsonb NOT NULL) ON COMMIT DROP;
INSERT INTO restore_manifest VALUES (convert_from(decode(:'manifest', 'base64'), 'UTF8')::jsonb);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM restore_manifest CROSS JOIN public.wa_restore_state s
    WHERE value->'version' = '3'::jsonb
      AND value->>'source_id'=s.source_id
      AND (s.purpose<>'migration' OR value->>'cut'=s.digest)
      AND (value->>'issued_at')::bigint BETWEEN s.started AND extract(epoch FROM now()) + 300
      AND jsonb_typeof(value->'users') = 'array'
      AND jsonb_typeof(value->'profiles') = 'array'
  ) THEN
    RAISE EXCEPTION 'Inventario de privacidad inválido';
  END IF;
END $$;

CREATE TEMP TABLE reviewed_users (
  id uuid PRIMARY KEY,
  disabled boolean NOT NULL
) ON COMMIT DROP;
INSERT INTO reviewed_users
  SELECT u.* FROM restore_manifest, jsonb_to_recordset(value->'users') AS u(id uuid, disabled boolean);

CREATE TEMP TABLE reviewed_profiles (
  profile text PRIMARY KEY CHECK (profile ~ '^[a-z][a-z0-9-]{0,23}$'),
  owner_id uuid NOT NULL REFERENCES reviewed_users(id),
  days integer NOT NULL CHECK (days BETWEEN 1 AND 3650),
  active boolean NOT NULL,
  excluded jsonb NOT NULL CHECK (jsonb_typeof(excluded)='array')
) ON COMMIT DROP;
INSERT INTO reviewed_profiles
  SELECT p.* FROM restore_manifest, jsonb_to_recordset(value->'profiles') AS p(profile text, owner_id uuid, days integer, active boolean, excluded jsonb);

UPDATE wa_identity.users u SET disabled_at=COALESCE(u.disabled_at, now())
  WHERE NOT EXISTS (SELECT FROM reviewed_users r WHERE r.id=u.id AND NOT r.disabled);

DO $$ BEGIN
  IF EXISTS (SELECT FROM wa_identity.users)
    AND NOT EXISTS (SELECT FROM wa_identity.users WHERE is_admin AND disabled_at IS NULL) THEN
    RAISE EXCEPTION 'No queda un administrador activo. Revisa el inventario de origen.';
  END IF;
END $$;

UPDATE wa.accounts a SET active=false
  WHERE NOT EXISTS (
    SELECT FROM wa_control.links l
    JOIN reviewed_profiles r ON r.profile=l.profile AND r.owner_id=l.owner_id
    JOIN wa_identity.users u ON u.id=l.owner_id
    WHERE l.profile=a.profile AND r.active AND u.disabled_at IS NULL
  );
UPDATE wa.accounts a SET retention_days=least(a.retention_days, r.days)
  FROM reviewed_profiles r JOIN wa_control.links l ON l.profile=r.profile AND l.owner_id=r.owner_id
  WHERE a.profile=l.profile;
UPDATE wa_control.links l SET retention=least(l.retention, a.retention_days)
  FROM wa.accounts a WHERE l.profile=a.profile;
-- Mantener también las exclusiones de la copia. Una copia anterior puede
-- desconocer la equivalencia entre el teléfono y el identificador de WhatsApp.
INSERT INTO wa.mcp_exclusions(account_id,alias)
  SELECT a.id,coalesce(k.pn_alias,e.alias)
    FROM reviewed_profiles r JOIN wa_control.links l ON l.profile=r.profile AND l.owner_id=r.owner_id
    JOIN wa.accounts a ON a.profile=l.profile
    CROSS JOIN LATERAL jsonb_array_elements_text(r.excluded) e(alias)
    LEFT JOIN wa.contact_aliases k ON k.account_id=a.id AND k.lid_alias=e.alias
  ON CONFLICT DO NOTHING;
SELECT wa.archive_prune();
COMMIT;
