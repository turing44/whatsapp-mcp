BEGIN;
-- Solo etiquetas de personas presentes en el archivo. Los alias se derivan por cuenta.
CREATE TABLE wa.contact_names (
  account_id uuid NOT NULL REFERENCES wa.accounts(id),
  alias text NOT NULL CHECK (alias ~ '^chat-[a-z0-9-]{43}$'),
  saved_name text NOT NULL CHECK (length(saved_name) BETWEEN 1 AND 120),
  PRIMARY KEY(account_id,alias)
);
ALTER TABLE wa.contact_names ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa.contact_names FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON wa.contact_names TO wa_ingester;
GRANT SELECT ON wa.contact_names TO wa_reader;
CREATE POLICY receive_names ON wa.contact_names TO wa_ingester
  USING (account_id=(SELECT wa.bound_account('receive')));
CREATE POLICY read_names ON wa.contact_names FOR SELECT TO wa_reader
  USING (account_id=(SELECT wa.bound_account('read')) AND (
    EXISTS (SELECT FROM wa.chats c WHERE c.account_id=contact_names.account_id AND c.alias=contact_names.alias)
    OR EXISTS (SELECT FROM wa.messages m WHERE m.account_id=contact_names.account_id AND m.sender_alias=contact_names.alias)
  ));

-- La equivalencia puede llegar después del nombre y de los primeros mensajes.
CREATE FUNCTION wa.move_contact_name() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  WITH moved AS (
    DELETE FROM wa.contact_names WHERE account_id=NEW.account_id AND alias=NEW.lid_alias RETURNING saved_name
  )
  INSERT INTO wa.contact_names SELECT NEW.account_id,NEW.pn_alias,saved_name FROM moved
    ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION wa.move_contact_name() FROM PUBLIC;
CREATE TRIGGER merge_name AFTER INSERT ON wa.contact_aliases
  FOR EACH ROW EXECUTE FUNCTION wa.move_contact_name();

CREATE FUNCTION wa.archive_save_names(p_names jsonb) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  account uuid := wa.bound_account('receive');
  affected integer;
BEGIN
  IF account IS NULL OR jsonb_array_length(p_names)>250 THEN RAISE insufficient_privilege; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(account::text,42));
  WITH entries AS (
    SELECT coalesce(k.pn_alias,n.item->>'alias') AS key,n.item->>'name' AS label,n.ord
    FROM jsonb_array_elements(p_names) WITH ORDINALITY AS n(item,ord)
    LEFT JOIN wa.contact_aliases k ON k.account_id=account AND k.lid_alias=n.item->>'alias'
  ), selected AS (
    SELECT DISTINCT ON (key) key,label FROM entries ORDER BY key,ord DESC
  )
  INSERT INTO wa.contact_names AS saved(account_id,alias,saved_name)
    SELECT account,key,label FROM selected s
    WHERE EXISTS (SELECT FROM wa.chats c WHERE c.account_id=account AND c.alias=s.key
                   AND NOT c.is_group AND c.capture_enabled)
       OR EXISTS (SELECT FROM wa.messages m JOIN wa.chats c ON c.account_id=m.account_id AND c.id=m.chat_id
                  WHERE m.account_id=account AND m.sender_alias=s.key AND c.capture_enabled AND m.body<>''
                    AND m.sent_at>=now()-make_interval(days=>(SELECT retention_days FROM wa.accounts WHERE id=account)))
    ON CONFLICT (account_id,alias) DO UPDATE SET saved_name=excluded.saved_name
      WHERE saved.saved_name IS DISTINCT FROM excluded.saved_name;
  GET DIAGNOSTICS affected = ROW_COUNT;
  RETURN affected;
END $$;
ALTER FUNCTION wa.archive_save_names(jsonb) OWNER TO wa_ingester;
REVOKE ALL ON FUNCTION wa.archive_save_names(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.archive_save_names(jsonb) TO wa_receiver;
COMMIT;
