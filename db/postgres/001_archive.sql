-- Fase 1. Base dedicada y vacía. Aplicar con el rol de migración, nunca con el del MCP.
BEGIN;
CREATE ROLE wa_owner NOLOGIN;
CREATE ROLE wa_reader NOLOGIN;
CREATE ROLE wa_receiver NOLOGIN;
CREATE SCHEMA wa AUTHORIZATION wa_owner;
SET LOCAL ROLE wa_owner;
REVOKE ALL ON SCHEMA wa FROM PUBLIC;
GRANT USAGE ON SCHEMA wa TO wa_reader, wa_receiver;

-- Una cuenta representa un número. La relación con los usuarios del panel es independiente.
CREATE TABLE wa.accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile text UNIQUE NOT NULL CHECK (profile ~ '^[a-z][a-z0-9-]{0,23}$'),
  time_zone text NOT NULL,
  active boolean NOT NULL DEFAULT true
);
CREATE TABLE wa.principals (
  login name PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES wa.accounts(id),
  purpose text NOT NULL CHECK (purpose IN ('read','receive'))
);

-- La identidad procede de la conexión autenticada. Ni el cliente MCP ni una variable
-- de sesión eligen la cuenta. Ningún servicio puede escribir en principals o accounts.
CREATE FUNCTION wa.bound_account(required_purpose text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT a.id FROM wa.principals p JOIN wa.accounts a ON a.id=p.account_id
  WHERE p.login=session_user AND p.purpose=required_purpose AND a.active
$$;
REVOKE ALL ON FUNCTION wa.bound_account(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wa.bound_account(text) TO wa_reader, wa_receiver;

CREATE TABLE wa.chats (
  account_id uuid NOT NULL REFERENCES wa.accounts(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  alias text NOT NULL CHECK (alias ~ '^[a-z0-9][a-z0-9_-]{0,47}$'),
  is_group boolean NOT NULL,
  capture_enabled boolean NOT NULL DEFAULT false,
  mcp_enabled boolean NOT NULL DEFAULT false,
  PRIMARY KEY (account_id,id),
  UNIQUE (account_id,alias)
);
CREATE TABLE wa.messages (
  account_id uuid NOT NULL,
  chat_id uuid NOT NULL,
  message_key text NOT NULL CHECK (length(message_key) BETWEEN 1 AND 100),
  sent_at timestamptz NOT NULL,
  author text NOT NULL,
  body text NOT NULL,
  PRIMARY KEY (account_id,chat_id,message_key),
  FOREIGN KEY (account_id,chat_id) REFERENCES wa.chats(account_id,id)
);
CREATE INDEX messages_by_chat ON wa.messages(account_id,chat_id,sent_at,message_key);
CREATE INDEX messages_by_time ON wa.messages(account_id,sent_at,chat_id,message_key);

ALTER TABLE wa.chats ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa.chats FORCE ROW LEVEL SECURITY;
ALTER TABLE wa.messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa.messages FORCE ROW LEVEL SECURITY;
GRANT SELECT ON wa.chats TO wa_reader, wa_receiver;
GRANT SELECT ON wa.messages TO wa_reader;
GRANT INSERT ON wa.messages TO wa_receiver;
CREATE POLICY permitted_chats ON wa.chats FOR SELECT TO wa_reader
  USING (account_id=(SELECT wa.bound_account('read')) AND mcp_enabled);
CREATE POLICY collected_chats ON wa.chats FOR SELECT TO wa_receiver
  USING (account_id=(SELECT wa.bound_account('receive')) AND capture_enabled);

-- EXISTS hereda el filtro RLS de chats. Ocultar un chat también oculta su historial.
CREATE POLICY permitted_messages ON wa.messages FOR SELECT TO wa_reader
  USING (account_id=(SELECT wa.bound_account('read')) AND EXISTS (
    SELECT 1 FROM wa.chats c WHERE c.account_id=messages.account_id AND c.id=messages.chat_id AND c.mcp_enabled
  ));
CREATE POLICY collected_messages ON wa.messages FOR INSERT TO wa_receiver
  WITH CHECK (account_id=(SELECT wa.bound_account('receive')) AND EXISTS (
    SELECT 1 FROM wa.chats c WHERE c.account_id=messages.account_id AND c.id=messages.chat_id AND c.capture_enabled
  ));
COMMIT;
