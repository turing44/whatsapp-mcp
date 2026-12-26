-- Los identificadores y las claves de mensaje coinciden deliberadamente entre cuentas.
SET SESSION AUTHORIZATION unassigned;
DO $$ BEGIN
  IF EXISTS(SELECT FROM wa.messages) OR EXISTS(SELECT FROM wa.chats) THEN
    RAISE EXCEPTION 'Conexión sin asignación con datos';
  END IF;
END $$;
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION reader_1;
DO $$ BEGIN
  IF has_table_privilege('wa.messages','INSERT,UPDATE,DELETE,TRUNCATE')
    OR has_table_privilege('wa.principals','SELECT,INSERT,UPDATE,DELETE')
    OR has_table_privilege('wa.chats','UPDATE') THEN
    RAISE EXCEPTION 'Permisos excesivos del lector';
  END IF;
END $$;
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION receiver_1;
DO $$
DECLARE a uuid := lpad('1',32,'0')::uuid;
        b uuid := lpad('2',32,'0')::uuid;
        paused uuid := lpad('3',32,'0')::uuid;
BEGIN
  IF has_table_privilege('wa.messages','SELECT,UPDATE,DELETE,TRUNCATE') THEN
    RAISE EXCEPTION 'Permisos excesivos del receptor';
  END IF;
  BEGIN
    INSERT INTO wa.messages VALUES (b,a,'nuevo',now(),'Yo','otra cuenta');
    RAISE EXCEPTION 'Inserción cruzada';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO wa.messages VALUES (a,paused,'nuevo',now(),'Yo','pausado');
    RAISE EXCEPTION 'Captura en chat pausado';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  INSERT INTO wa.messages VALUES (a,b,'nuevo',now(),'Yo','privado') ON CONFLICT DO NOTHING;
  INSERT INTO wa.messages VALUES (a,b,'nuevo',now(),'Yo','privado') ON CONFLICT DO NOTHING;
  IF FOUND THEN RAISE EXCEPTION 'Mensaje duplicado'; END IF;
END $$;
RESET SESSION AUTHORIZATION;

UPDATE wa.chats SET mcp_enabled=false WHERE alias='casa' AND account_id=lpad('1',32,'0')::uuid;
SET SESSION AUTHORIZATION reader_1;
DO $$ BEGIN
  IF (SELECT count(*) FROM wa.messages)<>1000 OR EXISTS(SELECT FROM wa.messages WHERE body<>'perfil-1/pausado') THEN
    RAISE EXCEPTION 'La retirada de permiso no se aplicó al historial';
  END IF;
END $$;
RESET SESSION AUTHORIZATION;
UPDATE wa.accounts SET active=false WHERE profile='perfil-1';
SET SESSION AUTHORIZATION reader_1;
DO $$ BEGIN
  IF EXISTS(SELECT FROM wa.messages) THEN RAISE EXCEPTION 'Perfil inactivo con lectura'; END IF;
END $$;
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION reader_2;
DO $$ BEGIN
  IF (SELECT count(*) FROM wa.messages)<>2000 THEN RAISE EXCEPTION 'Revocación afectó a otra cuenta'; END IF;
END $$;
RESET SESSION AUTHORIZATION;
