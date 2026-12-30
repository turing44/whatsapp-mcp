BEGIN;

-- Las concesiones ya emitidas mantienen su fecha límite y sus permisos.
ALTER TABLE wa_control.oauth_grants ADD COLUMN rolling boolean NOT NULL DEFAULT false;

-- Una excepción persiste aunque caduquen los mensajes o aún no exista un chat directo.
CREATE TABLE wa.mcp_exclusions (
  account_id uuid NOT NULL REFERENCES wa.accounts(id),
  alias text NOT NULL CHECK (alias ~ '^[a-z0-9][a-z0-9_-]{0,47}$'),
  PRIMARY KEY(account_id,alias)
);
ALTER TABLE wa.mcp_exclusions ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa.mcp_exclusions FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, DELETE ON wa.mcp_exclusions TO wa_maintenance, wa_ingester;
GRANT SELECT ON wa.mcp_exclusions TO wa_reader;
CREATE POLICY manage_exclusions ON wa.mcp_exclusions TO wa_maintenance USING (true);
CREATE POLICY merge_exclusions ON wa.mcp_exclusions TO wa_ingester
  USING (account_id=(SELECT wa.bound_account('receive')));
CREATE POLICY read_exclusions ON wa.mcp_exclusions FOR SELECT TO wa_reader
  USING (account_id=(SELECT wa.bound_account('read')));

-- Estas políticas se suman a las de cuenta, chat, retención y cuerpo no vacío.
-- permitted_messages consulta wa.chats bajo el mismo lector, por lo que también
-- oculta los mensajes propios de una conversación excluida.
CREATE POLICY filter_chats ON wa.chats AS RESTRICTIVE FOR SELECT TO wa_reader
  USING (alias NOT IN (SELECT e.alias FROM wa.mcp_exclusions e));
CREATE POLICY filter_senders ON wa.messages AS RESTRICTIVE FOR SELECT TO wa_reader
  USING (author='Yo' OR sender_alias NOT IN (SELECT e.alias FROM wa.mcp_exclusions e));
CREATE POLICY filter_names ON wa.contact_names AS RESTRICTIVE FOR SELECT TO wa_reader
  USING (alias NOT IN (SELECT e.alias FROM wa.mcp_exclusions e));

CREATE OR REPLACE FUNCTION wa.unresolved_deletions() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM wa.messages m JOIN wa.chats c ON c.account_id=m.account_id AND c.id=m.chat_id
    JOIN wa.accounts a ON a.id=c.account_id
    WHERE m.account_id=wa.bound_account('read') AND c.mcp_enabled AND NOT c.is_group
      AND m.body='' AND m.deleted_revision=0 AND m.sent_at>=now()-make_interval(days=>a.retention_days)
      AND NOT EXISTS (SELECT FROM wa.mcp_exclusions e WHERE e.account_id=c.account_id AND e.alias=c.alias)
  )
$$;

-- El receptor ya serializa la reconciliación por cuenta. Prevalece la exclusión.
CREATE FUNCTION wa.move_exclusion() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM wa.mcp_exclusions WHERE account_id=NEW.account_id AND alias=NEW.lid_alias;
  IF FOUND THEN
    INSERT INTO wa.mcp_exclusions VALUES (NEW.account_id,NEW.pn_alias) ON CONFLICT DO NOTHING;
  END IF;
  IF EXISTS (SELECT FROM wa.mcp_exclusions WHERE account_id=NEW.account_id AND alias=NEW.pn_alias) THEN
    UPDATE wa.accounts SET layout_revision=layout_revision+1 WHERE id=NEW.account_id;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION wa.move_exclusion() FROM PUBLIC;
CREATE TRIGGER merge_exclusion AFTER INSERT ON wa.contact_aliases
  FOR EACH ROW EXECUTE FUNCTION wa.move_exclusion();

GRANT UPDATE (layout_revision) ON wa.accounts TO wa_maintenance;
GRANT SELECT ON wa.contact_names TO wa_maintenance;
CREATE POLICY panel_names ON wa.contact_names FOR SELECT TO wa_maintenance USING (true);

-- Lista del titular, sin cuerpos ni direcciones. Incluye personas que solo aparecen en grupos.
CREATE FUNCTION wa.access_list(p_profile text,p_owner uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH own AS (
    SELECT a.id,a.layout_revision,now()-make_interval(days=>a.retention_days) AS cutoff
    FROM wa.accounts a JOIN wa_control.links l USING(profile)
    WHERE a.active AND a.profile=p_profile AND l.owner_id=p_owner
  ), participants AS (
    SELECT DISTINCT ON (m.sender_alias) m.sender_alias AS alias,m.author,c.display_name AS sample
    FROM own o JOIN wa.messages m ON m.account_id=o.id
    JOIN wa.chats c ON c.id=m.chat_id AND c.account_id=o.id
    WHERE c.is_group AND c.mcp_enabled AND m.sender_alias IS NOT NULL AND m.body<>'' AND m.sent_at>=o.cutoff
    ORDER BY m.sender_alias,m.sent_at DESC,m.message_key
  ), entries AS (
    SELECT c.alias FROM wa.chats c JOIN own o ON o.id=c.account_id WHERE c.mcp_enabled
    UNION SELECT alias FROM participants
    UNION SELECT e.alias FROM wa.mcp_exclusions e JOIN own o ON o.id=e.account_id
  )
  SELECT jsonb_build_object('version',o.layout_revision::text,'entries',coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'alias',k.alias,'label',coalesce(n.saved_name,c.display_name,p.author),
      'category',CASE WHEN c.is_group THEN 'group' WHEN c.id IS NULL THEN 'participant' ELSE 'direct' END,
      'sample',p.sample,'author',p.author,'allowed',e.alias IS NULL))
    FROM entries k LEFT JOIN wa.chats c ON c.account_id=o.id AND c.alias=k.alias
    LEFT JOIN wa.contact_names n ON n.account_id=o.id AND n.alias=k.alias AND NOT coalesce(c.is_group,false)
    LEFT JOIN participants p ON p.alias=k.alias
    LEFT JOIN wa.mcp_exclusions e ON e.account_id=o.id AND e.alias=k.alias
  ),'[]'::jsonb)) FROM own o
$$;
ALTER FUNCTION wa.access_list(text,uuid) OWNER TO wa_maintenance;
REVOKE ALL ON FUNCTION wa.access_list(text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.access_list(text,uuid) TO wa_app;

CREATE FUNCTION wa.change_access(p_profile text,p_owner uuid,p_version bigint,p_allow text[],p_hide text[])
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  account uuid;
  current_list jsonb;
BEGIN
  SELECT a.id INTO account FROM wa.accounts a JOIN wa_control.links l USING(profile)
    WHERE a.active AND a.profile=p_profile AND l.owner_id=p_owner;
  IF account IS NULL THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(account::text,42));
  current_list := wa.access_list(p_profile,p_owner);
  IF p_version IS NULL OR (current_list->>'version')::bigint IS DISTINCT FROM p_version
    OR EXISTS (
      SELECT unnest(p_allow || p_hide) EXCEPT
      SELECT j->>'alias' FROM jsonb_array_elements(current_list->'entries') j
    ) OR p_allow && p_hide THEN RETURN false; END IF;
  DELETE FROM wa.mcp_exclusions WHERE account_id=account AND alias=ANY(p_allow);
  INSERT INTO wa.mcp_exclusions SELECT account,unnest(p_hide) ON CONFLICT DO NOTHING;
  UPDATE wa.accounts SET layout_revision=layout_revision+1 WHERE id=account;
  RETURN true;
END $$;
ALTER FUNCTION wa.change_access(text,uuid,bigint,text[],text[]) OWNER TO wa_maintenance;
REVOKE ALL ON FUNCTION wa.change_access(text,uuid,bigint,text[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.change_access(text,uuid,bigint,text[],text[]) TO wa_app;
COMMIT;
