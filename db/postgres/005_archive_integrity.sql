BEGIN;

-- Una reducción ya aplicada sigue vigente si una instalación antigua tenía valores distintos.
UPDATE wa.accounts a SET retention_days=least(a.retention_days,l.retention)
FROM wa_control.links l WHERE l.profile=a.profile AND a.retention_days<>l.retention;
UPDATE wa_control.links l SET retention=a.retention_days
FROM wa.accounts a WHERE l.profile=a.profile AND l.retention<>a.retention_days;
GRANT USAGE ON SCHEMA wa_control TO wa_maintenance;
GRANT SELECT, UPDATE (retention) ON wa_control.links TO wa_maintenance;
CREATE OR REPLACE FUNCTION wa.archive_retention(p_profile text, p_days integer)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM wa_control.links WHERE profile=p_profile FOR UPDATE;
  UPDATE wa.accounts SET retention_days=p_days WHERE profile=p_profile AND active;
  IF FOUND THEN
    UPDATE wa_control.links SET retention=p_days WHERE profile=p_profile;
  END IF;
END $$;

CREATE TABLE wa_control.owner_addresses (
  phone_hash text PRIMARY KEY,
  profile text NOT NULL REFERENCES wa_control.links(profile) ON DELETE CASCADE
);
INSERT INTO wa_control.owner_addresses (phone_hash,profile)
SELECT phone_hash,profile FROM wa_control.links WHERE phone_hash IS NOT NULL;
GRANT SELECT, INSERT ON wa_control.owner_addresses TO wa_app;

-- Los identificadores de contacto permanecen cifrados. El receptor los usa
-- para reconocer también las claves de mensaje que calculaba la versión anterior.
CREATE TABLE wa.contact_aliases (
  account_id uuid NOT NULL REFERENCES wa.accounts(id),
  lid_alias text NOT NULL,
  pn_alias text NOT NULL,
  lid_address text NOT NULL,
  pn_address text NOT NULL,
  PRIMARY KEY (account_id,lid_alias),
  UNIQUE (account_id,pn_alias),
  CHECK (lid_alias<>pn_alias),
  CHECK (lid_alias ~ '^chat-[a-z0-9-]{43}$' AND pn_alias ~ '^chat-[a-z0-9-]{43}$'),
  CHECK (length(lid_address) BETWEEN 1 AND 160 AND length(pn_address) BETWEEN 1 AND 160)
);
ALTER TABLE wa.contact_aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa.contact_aliases FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON wa.contact_aliases TO wa_ingester;
GRANT SELECT ON wa.contact_aliases TO wa_owner;
CREATE POLICY receive_aliases ON wa.contact_aliases TO wa_ingester
  USING (account_id=(SELECT wa.bound_account('receive')));
CREATE POLICY read_aliases ON wa.contact_aliases FOR SELECT TO wa_owner
  USING (account_id=(SELECT wa.bound_account('read')));

ALTER TABLE wa.accounts ADD COLUMN archive_revision bigint NOT NULL DEFAULT 0;
ALTER TABLE wa.accounts ADD COLUMN layout_revision bigint NOT NULL DEFAULT 0;
GRANT UPDATE (archive_revision,layout_revision) ON wa.accounts TO wa_ingester;

-- Un cursor anterior a una reconciliación de alias ya no identifica el mismo orden.
CREATE FUNCTION wa.archive_layout() RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT layout_revision FROM wa.accounts WHERE id=wa.bound_account('read')
$$;
ALTER FUNCTION wa.archive_layout() OWNER TO wa_owner;
REVOKE ALL ON FUNCTION wa.archive_layout() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.archive_layout() TO wa_reader;

-- Cada escritura de una cuenta avanza la misma frontera en orden de confirmación.
-- Se conserva con el archivo en las copias lógicas.
CREATE FUNCTION wa.archive_read_revision() RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT archive_revision FROM wa.accounts WHERE id=wa.bound_account('read')
$$;
ALTER FUNCTION wa.archive_read_revision() OWNER TO wa_owner;
REVOKE ALL ON FUNCTION wa.archive_read_revision() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.archive_read_revision() TO wa_reader;

ALTER TABLE wa.messages
  ADD COLUMN sender_alias text,
  ADD COLUMN legacy_keys text[] NOT NULL DEFAULT '{}',
  ADD COLUMN arrived_revision bigint NOT NULL DEFAULT 0,
  ADD COLUMN deleted_revision bigint;
ALTER TABLE wa.chats ADD COLUMN arrived_revision bigint NOT NULL DEFAULT 0;
UPDATE wa.messages SET deleted_revision=0 WHERE deleted;
GRANT UPDATE (sender_alias,legacy_keys,arrived_revision,deleted_revision), DELETE ON wa.messages TO wa_ingester;
GRANT UPDATE (alias,capture_enabled,mcp_enabled,arrived_revision), DELETE ON wa.chats TO wa_ingester;
CREATE INDEX messages_by_sender ON wa.messages(account_id,sender_alias) WHERE sender_alias IS NOT NULL;

-- Los borrados antiguos sin cuerpo no guardan el ID original de WhatsApp.
-- No adivinar qué texto corresponde al borrado si falta la nueva entrega.
CREATE INDEX legacy_deletions ON wa.messages(account_id,chat_id)
  WHERE body='' AND deleted_revision=0;
GRANT EXECUTE ON FUNCTION wa.bound_account(text) TO wa_maintenance;
CREATE FUNCTION wa.unresolved_deletions() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM wa.messages m JOIN wa.chats c ON c.account_id=m.account_id AND c.id=m.chat_id
    JOIN wa.accounts a ON a.id=c.account_id
    WHERE m.account_id=wa.bound_account('read') AND c.mcp_enabled AND NOT c.is_group
      AND m.body='' AND m.deleted_revision=0 AND m.sent_at>=now()-make_interval(days=>a.retention_days)
  )
$$;
ALTER FUNCTION wa.unresolved_deletions() OWNER TO wa_maintenance;
REVOKE ALL ON FUNCTION wa.unresolved_deletions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.unresolved_deletions() TO wa_reader;

CREATE FUNCTION wa.archive_read_alias(p_alias text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce((SELECT pn_alias FROM wa.contact_aliases WHERE lid_alias=p_alias),p_alias)
$$;
ALTER FUNCTION wa.archive_read_alias(text) OWNER TO wa_owner;
REVOKE ALL ON FUNCTION wa.archive_read_alias(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.archive_read_alias(text) TO wa_reader;

CREATE FUNCTION wa.archive_contact_addresses(p_alias text) RETURNS text[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  account uuid := wa.bound_account('receive');
  addresses text[];
BEGIN
  IF account IS NULL THEN RAISE insufficient_privilege; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(account::text, 42));
  SELECT ARRAY[lid_address,pn_address] INTO addresses FROM wa.contact_aliases
    WHERE account_id=account AND (lid_alias=p_alias OR pn_alias=p_alias);
  RETURN addresses;
END $$;
ALTER FUNCTION wa.archive_contact_addresses(text) OWNER TO wa_ingester;
REVOKE ALL ON FUNCTION wa.archive_contact_addresses(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.archive_contact_addresses(text) TO wa_receiver;

CREATE FUNCTION wa.archive_author(p_chat text, p_sender text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $$
  SELECT 'Contacto-' || left(encode(sha256(convert_to(p_chat || ':' || p_sender,'UTF8')),'hex'),10)
$$;
REVOKE ALL ON FUNCTION wa.archive_author(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.archive_author(text,text) TO wa_ingester;

CREATE FUNCTION wa.archive_map_contact(p_lid text, p_pn text, p_lid_address text, p_pn_address text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  account uuid := wa.bound_account('receive');
  old_chat wa.chats%ROWTYPE;
  new_chat wa.chats%ROWTYPE;
BEGIN
  IF account IS NULL THEN RAISE insufficient_privilege; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(account::text, 42));
  SELECT * INTO old_chat FROM wa.chats WHERE account_id=account AND alias=p_lid;
  SELECT * INTO new_chat FROM wa.chats WHERE account_id=account AND alias=p_pn;
  IF old_chat.is_group OR new_chat.is_group THEN RETURN false; END IF;
  INSERT INTO wa.contact_aliases VALUES (account,p_lid,p_pn,p_lid_address,p_pn_address)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;

  IF old_chat.id IS NOT NULL THEN
    UPDATE wa.accounts SET layout_revision=layout_revision+1 WHERE id=account;
  END IF;
  IF old_chat.id IS NOT NULL AND new_chat.id IS NULL THEN
    UPDATE wa.chats SET alias=p_pn WHERE account_id=account AND id=old_chat.id;
  ELSIF old_chat.id IS NOT NULL THEN
    UPDATE wa.chats SET display_name=coalesce(new_chat.display_name,old_chat.display_name),
      capture_enabled=new_chat.capture_enabled AND old_chat.capture_enabled,
      mcp_enabled=new_chat.mcp_enabled AND old_chat.mcp_enabled,
      arrived_revision=least(new_chat.arrived_revision,old_chat.arrived_revision)
    WHERE account_id=account AND id=new_chat.id;
    INSERT INTO wa.messages AS m (
      account_id,chat_id,message_key,sent_at,author,body,deleted,sender_alias,legacy_keys,arrived_revision,deleted_revision
    )
    SELECT account,new_chat.id,message_key,sent_at,author,body,deleted,sender_alias,legacy_keys,arrived_revision,deleted_revision
    FROM wa.messages WHERE account_id=account AND chat_id=old_chat.id
    ON CONFLICT (account_id,chat_id,message_key) DO UPDATE SET
      deleted=m.deleted OR excluded.deleted,
      deleted_revision=least(m.deleted_revision,excluded.deleted_revision),
      sent_at=CASE WHEN m.body='' THEN excluded.sent_at ELSE m.sent_at END,
      author=CASE WHEN m.body='' THEN excluded.author ELSE m.author END,
      sender_alias=coalesce(m.sender_alias,excluded.sender_alias),
      body=CASE WHEN m.body='' THEN excluded.body ELSE m.body END,
      arrived_revision=CASE WHEN m.body='' THEN excluded.arrived_revision ELSE m.arrived_revision END,
      legacy_keys=ARRAY(SELECT DISTINCT unnest(m.legacy_keys || excluded.legacy_keys));
    DELETE FROM wa.messages WHERE account_id=account AND chat_id=old_chat.id;
    DELETE FROM wa.chats WHERE account_id=account AND id=old_chat.id;
  END IF;

  UPDATE wa.messages m SET sender_alias=p_pn,author=wa.archive_author(c.alias,p_pn)
  FROM wa.chats c WHERE c.account_id=account AND m.account_id=c.account_id AND m.chat_id=c.id AND (
    m.sender_alias=p_lid OR (c.alias=p_pn AND m.author<>'Yo')
  );
  RETURN true;
END $$;
ALTER FUNCTION wa.archive_map_contact(text,text,text,text) OWNER TO wa_ingester;
REVOKE ALL ON FUNCTION wa.archive_map_contact(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.archive_map_contact(text,text,text,text) TO wa_receiver;

CREATE FUNCTION wa.archive_ingest(
  p_alias text, p_name text, p_group boolean, p_key text, p_at timestamptz,
  p_sender text, p_body text, p_deleted boolean, p_legacy_keys text[]
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  account uuid := wa.bound_account('receive');
  conversation uuid;
  chat_alias text;
  sender text;
  cutoff timestamptz;
  event_revision bigint;
  previous wa.messages%ROWTYPE;
  prior_deletion bigint;
  old_keys text[];
  candidates text[] := array_append(p_legacy_keys,p_key);
  changed boolean;
BEGIN
  IF account IS NULL THEN RAISE insufficient_privilege; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(account::text, 42));
  SELECT now() - make_interval(days => retention_days) INTO STRICT cutoff FROM wa.accounts WHERE id=account;
  IF p_at<cutoff OR p_at>now() + interval '1 day' THEN RETURN false; END IF;
  UPDATE wa.accounts SET archive_revision=archive_revision+1 WHERE id=account
    RETURNING archive_revision INTO event_revision;
  chat_alias := coalesce((SELECT pn_alias FROM wa.contact_aliases WHERE account_id=account AND lid_alias=p_alias),p_alias);
  sender := coalesce((SELECT pn_alias FROM wa.contact_aliases WHERE account_id=account AND lid_alias=p_sender),p_sender);
  INSERT INTO wa.chats (account_id,alias,display_name,is_group,capture_enabled,mcp_enabled,arrived_revision)
    VALUES (account,chat_alias,NULLIF(p_name,''),p_group,true,true,event_revision)
    ON CONFLICT (account_id,alias) DO NOTHING;
  SELECT id INTO conversation FROM wa.chats WHERE account_id=account AND alias=chat_alias AND capture_enabled;
  IF conversation IS NULL THEN RETURN false; END IF;
  IF p_name IS NOT NULL AND p_name<>'' THEN
    UPDATE wa.chats SET display_name=p_name
    WHERE account_id=account AND id=conversation AND display_name IS DISTINCT FROM p_name;
  END IF;

  SELECT * INTO previous FROM wa.messages
  WHERE account_id=account AND chat_id=conversation AND message_key=ANY(candidates)
  ORDER BY (body<>'') DESC,(message_key=p_key) DESC,sent_at,message_key LIMIT 1;
  IF previous.body<>'' AND previous.author='Yo' THEN sender := NULL; END IF;
  SELECT deleted_revision INTO prior_deletion FROM wa.messages
    WHERE account_id=account AND chat_id=conversation AND message_key=ANY(candidates) AND deleted_revision IS NOT NULL
    ORDER BY deleted_revision LIMIT 1;
  IF p_deleted THEN prior_deletion := least(prior_deletion,event_revision); END IF;
  SELECT ARRAY(
    SELECT DISTINCT key FROM wa.messages m,
      unnest(array_append(m.legacy_keys,m.message_key)) AS keys(key)
    WHERE m.account_id=account AND m.chat_id=conversation AND m.message_key=ANY(candidates) AND key<>p_key
  ) INTO old_keys;
  changed := previous.message_key IS NULL OR (p_deleted AND NOT previous.deleted)
    OR (previous.body='' AND p_body<>'');
  IF NOT changed AND previous.message_key=p_key AND cardinality(old_keys)=cardinality(previous.legacy_keys)
    AND (sender IS NULL OR previous.sender_alias IS NOT NULL) THEN
    RETURN false;
  END IF;

  IF previous.message_key<>p_key OR EXISTS (
    SELECT 1 FROM wa.messages WHERE account_id=account AND chat_id=conversation
      AND message_key=ANY(candidates) AND message_key<>p_key AND body<>''
  ) THEN
    UPDATE wa.accounts SET layout_revision=layout_revision+1 WHERE id=account;
  END IF;
  DELETE FROM wa.messages WHERE account_id=account AND chat_id=conversation AND message_key=ANY(candidates);
  INSERT INTO wa.messages (
    account_id,chat_id,message_key,sent_at,author,body,deleted,sender_alias,legacy_keys,arrived_revision,deleted_revision
  ) VALUES (
    account,conversation,p_key,CASE WHEN previous.body<>'' THEN previous.sent_at ELSE p_at END,
    CASE WHEN coalesce(previous.sender_alias,sender) IS NOT NULL THEN wa.archive_author(chat_alias,coalesce(previous.sender_alias,sender))
      WHEN previous.body<>'' THEN previous.author ELSE 'Yo' END,
    coalesce(nullif(previous.body,''),p_body),prior_deletion IS NOT NULL,
    coalesce(previous.sender_alias,sender),old_keys,
    CASE WHEN previous.body<>'' THEN previous.arrived_revision ELSE event_revision END,prior_deletion
  );
  RETURN changed;
END $$;
ALTER FUNCTION wa.archive_ingest(text,text,boolean,text,timestamptz,text,text,boolean,text[]) OWNER TO wa_ingester;
REVOKE ALL ON FUNCTION wa.archive_ingest(text,text,boolean,text,timestamptz,text,text,boolean,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.archive_ingest(text,text,boolean,text,timestamptz,text,text,boolean,text[]) TO wa_receiver;

COMMIT;
