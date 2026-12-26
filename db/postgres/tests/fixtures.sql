INSERT INTO wa.accounts (id,profile,time_zone)
SELECT lpad(i::text,32,'0')::uuid,'perfil-'||i,'Europe/Dublin' FROM generate_series(1,50) i;
INSERT INTO wa.principals
SELECT 'reader_'||i,lpad(i::text,32,'0')::uuid,'read' FROM generate_series(1,50) i
UNION ALL SELECT 'receiver_'||i,lpad(i::text,32,'0')::uuid,'receive' FROM generate_series(1,50) i;
INSERT INTO wa.chats (account_id,id,alias,is_group,capture_enabled,mcp_enabled)
SELECT a.id,lpad(c::text,32,'0')::uuid,alias,false,c<>3,c<>2
FROM wa.accounts a CROSS JOIN (VALUES (1,'casa'),(2,'privado'),(3,'pausado')) t(c,alias);
INSERT INTO wa.messages
SELECT c.account_id,c.id,n::text,now() - n*interval '1 minute','Yo',a.profile||'/'||c.alias
FROM wa.chats c JOIN wa.accounts a ON a.id=c.account_id CROSS JOIN generate_series(1,1000) n;
ANALYZE wa.chats;
ANALYZE wa.messages;
