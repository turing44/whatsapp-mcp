-- Solo datos sintéticos en una base desechable.
DO $$
DECLARE i integer;
BEGIN
  FOR i IN 1..50 LOOP
    EXECUTE format('CREATE ROLE %I LOGIN IN ROLE wa_reader', 'reader_'||i);
    EXECUTE format('CREATE ROLE %I LOGIN IN ROLE wa_receiver', 'receiver_'||i);
  END LOOP;
END $$;
CREATE ROLE unassigned LOGIN IN ROLE wa_reader;
