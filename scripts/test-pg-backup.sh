#!/usr/bin/env bash
# Ensayo local y desechable. Requiere Podman, Node.js 24 y las imágenes preparadas.
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")/.."
backup_image=${WA_BACKUP_TEST_IMAGE:-localhost/wa-pg-backup-test}
postgres_image=docker.io/library/postgres:18-bookworm
run_dir=$(mktemp -d)
containers=()
cleanup() {
  if [[ -n ${writer:-} ]]; then kill "$writer" 2>/dev/null || true; wait "$writer" || true; fi
  for container in "${containers[@]}"; do podman stop -t 5 "$container" >/dev/null 2>&1 || true; done
  rm -rf -- "$run_dir"
}
trap cleanup EXIT
mkdir -p "$run_dir"/{keys,backups,checks,fault}
for name in old new; do
  mkdir -p "$run_dir/$name"/{wire,sessions,config/app,config/tunnel}
  printf '%s' "synthetic-admin-$name" >"$run_dir/$name/config/admin-password"
done
printf '%s' 'synthetic-app' >"$run_dir/old/config/app/password"
printf '%s' 'synthetic-secret-0123456789-abcdefghijk' >"$run_dir/old/config/app/secret"
printf '%s' '{}' >"$run_dir/old/config/app/settings.json"
printf '%s' 'synthetic-tunnel' >"$run_dir/old/config/tunnel/token"

user=(--userns=keep-id --user "$(id -u):$(id -g)")
database() {
  local name=$1
  local base="$run_dir/$name"
  instance=$(podman run --pull=never --rm -d --network=none "${user[@]}" \
    --tmpfs /var/lib/postgresql:rw,size=128m,mode=1777 \
    -v "$base/wire:/var/run/postgresql:rw,z" \
    -e POSTGRES_PASSWORD="synthetic-admin-$name" -e POSTGRES_INITDB_ARGS=--auth-local=scram-sha-256 \
    "$postgres_image" -c listen_addresses=)
  containers+=("$instance")
  for i in {1..20}; do
    if podman exec "$instance" sh -ec 'test "$(cat /proc/1/comm)" = postgres && pg_isready -q -U postgres'; then return 0; fi
    podman container exists "$instance" || return 1
    sleep 1
  done
  return 1
}
psql() {
  podman exec -i -e PGPASSWORD="synthetic-admin-$1" "$instance" psql -X -Atqw -v ON_ERROR_STOP=1 -U postgres "${@:2}"
}
helper() {
  podman run --pull=never --rm --network=none --cap-drop=ALL --security-opt=no-new-privileges \
    --read-only "${user[@]}" --tmpfs /tmp:rw,size=64m,mode=1777 \
    -v "$PWD/scripts/pg-backup.sh:/test/pg-backup.sh:ro,z" --entrypoint /bin/sh "$@"
}
database old
psql old -c "CREATE ROLE wa_app LOGIN PASSWORD 'synthetic-app'"
for migration in db/postgres/[0-9][0-9][0-9]_*.sql; do psql old <"$migration"; done
psql old <<'SQL'
DO $$ BEGIN PERFORM wa.provision_account('prueba','Europe/Dublin',repeat('c',43),repeat('d',43)); END $$;
INSERT INTO wa.chats(account_id,alias,is_group,capture_enabled,mcp_enabled)
  SELECT id,'grupo',true,true,true FROM wa.accounts WHERE profile='prueba';
INSERT INTO wa.messages(account_id,chat_id,message_key,sent_at,author,body)
  SELECT account_id,id,'prueba',now(),'Yo','Texto sintético' FROM wa.chats
  UNION ALL SELECT account_id,id,'expira',now()-interval '10 days','Yo','Mensaje que caduca' FROM wa.chats;
INSERT INTO wa_identity.users(id,email,password_hash) VALUES
  ('b8f82c2f-92b0-4ddc-9a9d-e858d2f07a14','synthetic@example.test','fake-hash'),
  ('3449121c-4c8f-479b-b53c-1d7817f1cf02','old@example.test','fake-hash');
UPDATE wa_identity.users SET is_admin=true WHERE email='synthetic@example.test';
INSERT INTO wa_control.links(profile,owner_id,label,linked,receiver_id) VALUES
  ('prueba','b8f82c2f-92b0-4ddc-9a9d-e858d2f07a14','Prueba',true,gen_random_uuid());
INSERT INTO wa_control.oauth_grants(id,actor,client_id,profile,revision,redirect_uri,scopes,granted_at,expires_at)
  VALUES ('731a8283-7628-4ed8-b8c7-1513e30cb1a8','b8f82c2f-92b0-4ddc-9a9d-e858d2f07a14',
    'ficticio','prueba',1,'https://synthetic.example.test/callback',ARRAY['whatsapp.read'],now(),now()+interval '1 hour');
INSERT INTO wa_control.oauth (kind,digest,payload,expires,grant_id)
  VALUES ('access','fake-digest','{}',now()+interval '1 hour','731a8283-7628-4ed8-b8c7-1513e30cb1a8');
INSERT INTO wa_control.oauth_client_revocations VALUES ('b8f82c2f-92b0-4ddc-9a9d-e858d2f07a14','otro',now());
INSERT INTO wa_identity.sessions VALUES ('x','b8f82c2f-92b0-4ddc-9a9d-e858d2f07a14',now(),now()+interval '1 hour');
INSERT INTO wa_identity.invites VALUES ('z','invite@example.test',false,now()+interval '1 hour');
SQL
mkdir -p "$run_dir/old/sessions/"{prueba,solo-outbox,.retired}
node --input-type=module - "$run_dir/old/sessions" <<'JS'
import { DatabaseSync } from 'node:sqlite'
for (const name of ['prueba','.retired']) {
  const db=new DatabaseSync(process.argv[2]+'/'+name+'/session.sqlite')
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE sample (body text); INSERT INTO sample VALUES ('ficticio')")
  db.close()
}
for (const name of ['prueba','solo-outbox']) {
  const db=new DatabaseSync(process.argv[2]+'/'+name+'/outbox.sqlite')
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE pending (body text)')
  if(name==='prueba') db.exec("INSERT INTO pending VALUES ('evento ficticio')")
  db.close()
}
JS

helper -v "$run_dir/keys:/keys:rw,z" -v "$run_dir/backups:/backups:rw,z" "$backup_image" /test/pg-backup.sh init-key
mkdir "$run_dir/offline"
mv "$run_dir/keys/recovery.agekey" "$run_dir/offline/recovery.agekey"
helper -v "$run_dir/keys:/keys:rw,z" -v "$run_dir/backups:/backups:rw,z" "$backup_image" /test/pg-backup.sh init-key
test ! -e "$run_dir/keys/recovery.agekey"
origin=(
  -v "$run_dir/old/config:/config:ro,z" -v "$run_dir/old/sessions:/sessions:ro,z"
  -v "$run_dir/old/wire:/run/postgresql:ro,z" -v "$run_dir/backups:/backups:rw,z" -v "$run_dir/checks:/checks:rw,z"
)
if helper "${origin[@]}" "$backup_image" /test/pg-backup.sh cut; then
  echo 'El corte aceptó una cola de recepción pendiente.' >&2
  exit 1
fi

# Termina el ayudante justo después de un volcado completo, antes de publicar la copia.
cat >"$run_dir/fault/pg_dump" <<'SH'
#!/bin/sh
/usr/bin/pg_dump "$@" && kill -TERM "$PPID"
SH
chmod +x "$run_dir/fault/pg_dump"
if helper "${origin[@]}" -v "$run_dir/fault:/fault:ro,z" "$backup_image" \
  -c 'PATH=/fault:$PATH exec /bin/sh /test/pg-backup.sh once'; then exit 1; fi
test ! -e "$run_dir/checks/last-artifact"
test -z "$(find "$run_dir/backups" -name '*.age' -print)"
# Otro perfil tiene una sesión viva con datos confirmados únicamente en WAL.
mkdir "$run_dir/old/sessions/live"
node --input-type=module - "$run_dir/old/sessions/live" <<'JS' &
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
const db = new DatabaseSync(process.argv[2]+'/session.sqlite')
db.exec("PRAGMA journal_mode=WAL; CREATE TABLE sample(body text); INSERT INTO sample VALUES ('activo')")
writeFileSync(process.argv[2]+'/ready','ok')
process.once('SIGTERM',()=>{db.close();process.exit(0)})
setInterval(()=>{},1000)
JS
writer=$!
for i in {1..50}; do
  [[ ! -s $run_dir/old/sessions/live/ready ]] || break
  sleep 0.1
done
test -s "$run_dir/old/sessions/live/session.sqlite-wal"
helper "${origin[@]}" "$backup_image" /test/pg-backup.sh once
kill "$writer"
wait "$writer"
writer=''
archive=("$run_dir/backups/"wa-pg-*.age)
test "${#archive[@]}" = 1 && test -s "${archive[0]}"
helper "${origin[@]}" "$backup_image" /test/pg-backup.sh verify
mv "${archive[0]}" "$run_dir/hidden"
if helper "${origin[@]}" "$backup_image" /test/pg-backup.sh verify; then exit 1; fi
mv "$run_dir/hidden" "${archive[0]}"
read -r _ artifact bytes fingerprint <"$run_dir/checks/last-artifact"
test "$artifact" = "${archive[0]##*/}"
test "$(stat -c %s "${archive[0]}")" = "$bytes"
printf '%s  %s\n' "$fingerprint" "${archive[0]}" | sha256sum -c

helper -v "${archive[0]}:/input/copy.age:ro,z" -v "$run_dir/offline:/keys:ro,z" "$backup_image" -ec '
  set -o pipefail
  age -d -i /keys/recovery.agekey /input/copy.age | tar -xz -C /tmp
  test ! -e /tmp/config/admin-password
  ! grep -q "^ALTER ROLE \"postgres\" " /tmp/roles.sql
'

database new
psql new -c "CREATE ROLE wa_app LOGIN PASSWORD 'wrong-synthetic-password'"
target=(
  -v "${archive[0]}:/input/copy.age:ro,z" -v "$run_dir/offline:/keys:ro,z"
  -v "$run_dir/new/config:/config:rw,z" -v "$run_dir/new/sessions:/sessions:rw,z"
  -v "$run_dir/new/wire:/run/postgresql:ro,z"
)
# El primer movimiento de configuración ocurre después del COMMIT de PostgreSQL.
cat >"$run_dir/fault/mv" <<'SH'
#!/bin/sh
kill -TERM "$PPID"
SH
chmod +x "$run_dir/fault/mv"
if helper "${target[@]}" -v "$run_dir/fault:/fault:ro,z" "$backup_image" \
  -c 'PATH=/fault:$PATH exec /bin/sh /test/pg-backup.sh restore'; then exit 1; fi
test "$(psql new -c 'SELECT digest FROM public.wa_restore_state')" = "$fingerprint"
test ! -e "$run_dir/new/config/app/password"
helper "${target[@]}" "$backup_image" /test/pg-backup.sh restore
test "$(cat "$run_dir/new/config/admin-password")" = 'synthetic-admin-new'
for path in app/password app/secret app/settings.json tunnel/token; do
  cmp "$run_dir"/{old,new}/config/"$path"
done
test ! -e "$run_dir/new/sessions/.retired"
test ! -e "$run_dir/new/sessions/solo-outbox/session.sqlite"
test -s "$run_dir/new/sessions/solo-outbox/outbox.sqlite"
node --input-type=module - "$run_dir/new/sessions/prueba/session.sqlite" <<'JS'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
const db = new DatabaseSync(process.argv[2], { readOnly: true })
assert.equal(db.prepare('SELECT body FROM sample').get()?.body,'ficticio')
const live=new DatabaseSync(process.argv[2].replace('/prueba/','/live/'),{readOnly:true})
assert.equal(live.prepare('SELECT body FROM sample').get()?.body,'activo')
live.close()
db.close()
JS
test "$(psql new -c 'SELECT enabled::integer, revision FROM wa_control.links')" = '0|2'
for table in wa_identity.sessions wa_identity.invites wa_control.oauth wa_control.oauth_grants wa_control.oauth_client_revocations; do
  test "$(psql new -c "SELECT count(*) FROM $table")" = 0
done
test "$(podman exec -e PGPASSWORD=synthetic-app "$instance" psql -X -Atqw -U wa_app -d postgres \
  -c "SELECT id IS NOT NULL FROM wa.archive_info('prueba')")" = 't'
reader=$(psql new -c "SELECT login FROM wa.principals WHERE purpose='read'")
reader_password=$(printf 'c%.0s' {1..43})
test "$(podman exec -e PGPASSWORD="$reader_password" "$instance" psql -X -Atqw -U "$reader" -d postgres \
  -c 'SELECT count(*) FROM wa.messages')" = 2
source_id=$(sha256sum "$run_dir/old/config/app/secret")
manifest='{"version":3,"issued_at":'$(date +%s)',"source_id":"'${source_id%% *}'","users":[{"id":"b8f82c2f-92b0-4ddc-9a9d-e858d2f07a14","disabled":false}],"profiles":[{"profile":"prueba","owner_id":"b8f82c2f-92b0-4ddc-9a9d-e858d2f07a14","days":1,"active":true,"excluded":["alias-nuevo"]}]}'
if { printf '\\set manifest %s\n' "$(printf '%s' "${manifest/${source_id%% *}/wrong}" | base64 -w0)"
     cat scripts/restore-privacy.sql
   } | psql new 2>/dev/null; then exit 1; fi
{
  printf '\\set manifest %s\n' "$(printf '%s' "$manifest" | base64 -w0)"
  cat scripts/restore-privacy.sql
} | psql new
test "$(psql new -c 'SELECT count(*) FROM wa_identity.users WHERE disabled_at IS NOT NULL')" = 1
test "$(psql new -c 'SELECT retention_days FROM wa.accounts')" = 1
test "$(psql new -c 'SELECT count(*) FROM wa.messages')" = 1
test "$(podman exec -e PGPASSWORD="$reader_password" "$instance" psql -X -Atqw -U "$reader" -d postgres \
  -c 'SELECT body FROM wa.messages')" = 'Texto sintético'
test "$(psql new -c 'SELECT alias FROM wa.mcp_exclusions')" = 'alias-nuevo'
echo 'Copia interrumpida, reanudación tras commit, cola SQLite, revocaciones, bajas y retención verificadas.'
