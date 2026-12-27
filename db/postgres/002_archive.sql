-- Migración de producción. El aprovisionamiento inicial debe crear wa_app antes.
BEGIN;
CREATE ROLE wa_provisioner NOLOGIN CREATEROLE;
CREATE ROLE wa_ingester NOLOGIN;
CREATE ROLE wa_maintenance NOLOGIN;
GRANT wa_reader, wa_receiver TO wa_provisioner WITH ADMIN TRUE, SET FALSE, INHERIT FALSE;
GRANT USAGE ON SCHEMA wa TO wa_app, wa_provisioner, wa_ingester, wa_maintenance;

ALTER TABLE wa.accounts ADD COLUMN retention_days integer NOT NULL DEFAULT 90
  CHECK (retention_days BETWEEN 1 AND 3650);
ALTER TABLE wa.chats ADD COLUMN display_name text;
ALTER TABLE wa.messages ADD COLUMN deleted boolean NOT NULL DEFAULT false;

GRANT SELECT, INSERT ON wa.accounts, wa.principals TO wa_provisioner;
GRANT SELECT ON wa.accounts TO wa_ingester;
GRANT SELECT, UPDATE (retention_days, active) ON wa.accounts TO wa_maintenance;
GRANT SELECT, INSERT, UPDATE (display_name) ON wa.chats TO wa_ingester;
GRANT SELECT, INSERT, UPDATE (deleted, sent_at, author, body) ON wa.messages TO wa_ingester;
GRANT SELECT ON wa.chats, wa.messages TO wa_maintenance;
GRANT DELETE ON wa.messages TO wa_maintenance;
REVOKE INSERT ON wa.messages FROM wa_receiver;
GRANT EXECUTE ON FUNCTION wa.bound_account(text) TO wa_ingester;

-- Dentro de la función de ingesta se mantiene la identidad de la conexión original.
CREATE POLICY ingest_chats ON wa.chats FOR ALL TO wa_ingester
  USING (account_id=(SELECT wa.bound_account('receive')))
  WITH CHECK (account_id=(SELECT wa.bound_account('receive')));
CREATE POLICY ingest_messages ON wa.messages FOR ALL TO wa_ingester
  USING (account_id=(SELECT wa.bound_account('receive')))
  WITH CHECK (account_id=(SELECT wa.bound_account('receive')));
CREATE POLICY count_chats ON wa.chats FOR SELECT TO wa_maintenance USING (true);
CREATE POLICY count_messages ON wa.messages FOR SELECT TO wa_maintenance USING (true);
CREATE POLICY prune_messages ON wa.messages FOR DELETE TO wa_maintenance USING (true);

CREATE FUNCTION wa.read_context()
RETURNS TABLE (account_id uuid, time_zone text, cutoff timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT a.id, a.time_zone, now() - make_interval(days => a.retention_days)
  FROM wa.accounts a WHERE a.id=wa.bound_account('read')
$$;
ALTER FUNCTION wa.read_context() OWNER TO wa_owner;
REVOKE ALL ON FUNCTION wa.read_context() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.read_context() TO wa_reader;

ALTER POLICY permitted_messages ON wa.messages USING (
  account_id=(SELECT c.account_id FROM wa.read_context() c)
  AND sent_at >= (SELECT c.cutoff FROM wa.read_context() c)
  AND body <> ''
  AND EXISTS (
    SELECT FROM wa.chats c WHERE c.account_id=messages.account_id AND c.id=messages.chat_id AND c.mcp_enabled
  )
);

-- Se crean dos roles por cuenta. Los nombres se derivan en la base de un UUID
-- generado aquí. La repetición de la operación no altera contraseñas ni revive cuentas.
CREATE FUNCTION wa.provision_account(p_profile text, p_zone text, p_read text, p_receive text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  account uuid;
  role_suffix text;
  reader_role name;
  receiver_role name;
BEGIN
  IF p_read IS NULL OR p_read !~ '^[A-Za-z0-9_-]{43}$'
    OR p_receive IS NULL OR p_receive !~ '^[A-Za-z0-9_-]{43}$' THEN
    RAISE EXCEPTION 'Credenciales de archivo inválidas';
  END IF;
  PERFORM now() AT TIME ZONE p_zone;
  INSERT INTO wa.accounts(profile, time_zone) VALUES (p_profile, p_zone)
    ON CONFLICT (profile) DO NOTHING RETURNING id INTO account;
  IF account IS NULL THEN
    SELECT id INTO STRICT account FROM wa.accounts WHERE profile=p_profile;
    RETURN account;
  END IF;

  role_suffix := replace(account::text, '-', '');
  reader_role := 'wa_r_' || role_suffix;
  receiver_role := 'wa_w_' || role_suffix;
  EXECUTE format('CREATE ROLE %I LOGIN CONNECTION LIMIT 4 IN ROLE wa_reader PASSWORD %L', reader_role, p_read);
  EXECUTE format('CREATE ROLE %I LOGIN CONNECTION LIMIT 4 IN ROLE wa_receiver PASSWORD %L', receiver_role, p_receive);
  INSERT INTO wa.principals VALUES (reader_role, account, 'read'), (receiver_role, account, 'receive');
  RETURN account;
END $$;
ALTER FUNCTION wa.provision_account(text,text,text,text) OWNER TO wa_provisioner;
REVOKE ALL ON FUNCTION wa.provision_account(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.provision_account(text,text,text,text) TO wa_app;

CREATE FUNCTION wa.archive_info(p_profile text)
RETURNS TABLE (id uuid, time_zone text, active boolean, retention_days integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT a.id, a.time_zone, a.active, a.retention_days FROM wa.accounts a WHERE a.profile=p_profile
$$;
ALTER FUNCTION wa.archive_info(text) OWNER TO wa_maintenance;
REVOKE ALL ON FUNCTION wa.archive_info(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.archive_info(text) TO wa_app;

CREATE FUNCTION wa.archive_summary(p_profile text)
RETURNS TABLE (messages integer, chats integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  WITH account AS (
    SELECT a.id, now() - make_interval(days => a.retention_days) AS cutoff
    FROM wa.accounts a WHERE a.profile=p_profile AND a.active
  )
  SELECT (SELECT count(*)::integer FROM wa.messages m JOIN account a ON a.id=m.account_id
          WHERE m.sent_at>=a.cutoff AND m.body<>''),
         (SELECT count(*)::integer FROM wa.chats c JOIN account a ON a.id=c.account_id)
$$;
ALTER FUNCTION wa.archive_summary(text) OWNER TO wa_maintenance;
REVOKE ALL ON FUNCTION wa.archive_summary(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.archive_summary(text) TO wa_app;

CREATE FUNCTION wa.archive_retention(p_profile text, p_days integer)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE wa.accounts SET retention_days=p_days WHERE profile=p_profile AND active
$$;
ALTER FUNCTION wa.archive_retention(text,integer) OWNER TO wa_maintenance;
REVOKE ALL ON FUNCTION wa.archive_retention(text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.archive_retention(text,integer) TO wa_app;

CREATE FUNCTION wa.archive_disable(p_profile text)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE wa.accounts SET active=false WHERE profile=p_profile
$$;
ALTER FUNCTION wa.archive_disable(text) OWNER TO wa_maintenance;
REVOKE ALL ON FUNCTION wa.archive_disable(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.archive_disable(text) TO wa_app;

CREATE FUNCTION wa.archive_prune()
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE removed integer;
BEGIN
  DELETE FROM wa.messages m USING wa.accounts a
  WHERE m.account_id=a.id AND m.sent_at<now() - make_interval(days => a.retention_days);
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END $$;
ALTER FUNCTION wa.archive_prune() OWNER TO wa_maintenance;
REVOKE ALL ON FUNCTION wa.archive_prune() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.archive_prune() TO wa_app;

CREATE FUNCTION wa.archive_ingest(
  p_alias text, p_name text, p_group boolean, p_key text, p_at timestamptz,
  p_author text, p_body text, p_deleted boolean
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  account uuid := wa.bound_account('receive');
  conversation uuid;
  cutoff timestamptz;
BEGIN
  IF account IS NULL THEN RAISE insufficient_privilege; END IF;
  SELECT now() - make_interval(days => retention_days) INTO STRICT cutoff FROM wa.accounts WHERE id=account;
  IF p_at<cutoff OR p_at>now() + interval '1 day' THEN RETURN false; END IF;
  INSERT INTO wa.chats (account_id, alias, display_name, is_group, capture_enabled, mcp_enabled)
    VALUES (account, p_alias, NULLIF(p_name,''), p_group, true, true)
    ON CONFLICT (account_id,alias) DO NOTHING;
  SELECT id INTO conversation FROM wa.chats WHERE account_id=account AND alias=p_alias AND capture_enabled;
  IF conversation IS NULL THEN RETURN false; END IF;
  IF p_name IS NOT NULL AND p_name<>'' THEN
    UPDATE wa.chats SET display_name=p_name
    WHERE account_id=account AND id=conversation AND display_name IS DISTINCT FROM p_name;
  END IF;

  -- Un borrado puede llegar antes que su mensaje. La marca sobrevive al reenvío.
  INSERT INTO wa.messages AS m (account_id,chat_id,message_key,sent_at,author,body,deleted)
    VALUES (account,conversation,p_key,p_at,p_author,p_body,p_deleted)
    ON CONFLICT (account_id,chat_id,message_key) DO UPDATE SET
      deleted=m.deleted OR excluded.deleted,
      sent_at=CASE WHEN m.body='' THEN excluded.sent_at ELSE m.sent_at END,
      author=CASE WHEN m.body='' THEN excluded.author ELSE m.author END,
      body=CASE WHEN m.body='' THEN excluded.body ELSE m.body END
    WHERE (excluded.deleted AND NOT m.deleted) OR (m.body='' AND excluded.body<>'');
  RETURN FOUND;
END $$;
ALTER FUNCTION wa.archive_ingest(text,text,boolean,text,timestamptz,text,text,boolean) OWNER TO wa_ingester;
REVOKE ALL ON FUNCTION wa.archive_ingest(text,text,boolean,text,timestamptz,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.archive_ingest(text,text,boolean,text,timestamptz,text,text,boolean) TO wa_receiver;

CREATE EXTENSION unaccent WITH SCHEMA wa;
REVOKE ALL ON FUNCTION wa.unaccent(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.unaccent(text) TO wa_reader;
COMMIT;
