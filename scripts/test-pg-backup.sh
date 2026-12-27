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
  for container in "${containers[@]}"; do podman stop -t 5 "$container" >/dev/null 2>&1 || true; done
  rm -rf -- "$run_dir"
}
trap cleanup EXIT
mkdir -p "$run_dir"/{keys,backups}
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
    --read-only "${user[@]}" --tmpfs /tmp:rw,size=64m,mode=1777 "$@"
}
database old
psql old -c "CREATE ROLE wa_app LOGIN PASSWORD 'synthetic-app'"
for migration in db/postgres/00{1,2,3,4}_*.sql; do psql old <"$migration"; done
psql old <<'SQL'
DO $$ BEGIN PERFORM wa.provision_account('prueba','Europe/Dublin',repeat('c',43),repeat('d',43)); END $$;
INSERT INTO wa.chats(account_id,alias,is_group,capture_enabled,mcp_enabled)
  SELECT id,'grupo',true,true,true FROM wa.accounts WHERE profile='prueba';
INSERT INTO wa.messages(account_id,chat_id,message_key,sent_at,author,body)
  SELECT account_id,id,'prueba',now(),'Yo','Texto sintético' FROM wa.chats;
INSERT INTO wa_identity.users(id,email,password_hash) VALUES
  ('b8f82c2f-92b0-4ddc-9a9d-e858d2f07a14','synthetic@example.test','fake-hash');
INSERT INTO wa_control.links(profile,owner_id,label,linked) VALUES
  ('prueba','b8f82c2f-92b0-4ddc-9a9d-e858d2f07a14','Prueba',true);
INSERT INTO wa_control.oauth VALUES ('access','fake-digest','{}',now()+interval '1 hour');
INSERT INTO wa_identity.sessions VALUES ('x','b8f82c2f-92b0-4ddc-9a9d-e858d2f07a14',now(),now()+interval '1 hour');
INSERT INTO wa_identity.invites VALUES ('z','invite@example.test',false,now()+interval '1 hour');
SQL
mkdir -p "$run_dir/old/sessions/"{prueba,.retired}
node --input-type=module - "$run_dir/old/sessions" <<'JS'
import { DatabaseSync } from 'node:sqlite'
for (const name of ['prueba','.retired']) {
  const db=new DatabaseSync(process.argv[2]+'/'+name+'/session.sqlite')
  db.exec("CREATE TABLE sample (body text); INSERT INTO sample VALUES ('ficticio')")
  db.close()
}
JS

helper -v "$run_dir/keys:/keys:rw,z" -v "$run_dir/backups:/backups:rw,z" "$backup_image" init-key
mkdir "$run_dir/offline"
mv "$run_dir/keys/recovery.agekey" "$run_dir/offline/recovery.agekey"
helper -v "$run_dir/keys:/keys:rw,z" -v "$run_dir/backups:/backups:rw,z" "$backup_image" init-key
test ! -e "$run_dir/keys/recovery.agekey"
helper -v "$run_dir/old/config:/config:ro,z" -v "$run_dir/old/sessions:/sessions:ro,z" \
  -v "$run_dir/old/wire:/run/postgresql:ro,z" -v "$run_dir/backups:/backups:rw,z" "$backup_image" once
archive=("$run_dir/backups/"wa-pg-*.age)
test "${#archive[@]}" = 1 && test -s "${archive[0]}"

database new
psql new -c "CREATE ROLE wa_app LOGIN PASSWORD 'wrong-synthetic-password'"
helper -v "${archive[0]}:/input/copy.age:ro,z" -v "$run_dir/offline:/keys:ro,z" \
  -v "$run_dir/new/config:/config:rw,z" -v "$run_dir/new/sessions:/sessions:rw,z" \
  -v "$run_dir/new/wire:/run/postgresql:ro,z" "$backup_image" restore
test "$(cat "$run_dir/new/config/admin-password")" = 'synthetic-admin-new'
for path in app/password app/secret app/settings.json tunnel/token; do
  cmp "$run_dir"/{old,new}/config/"$path"
done
test ! -e "$run_dir/new/sessions/.retired"
node --input-type=module - "$run_dir/new/sessions/prueba/session.sqlite" <<'JS'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
const db = new DatabaseSync(process.argv[2], { readOnly: true })
assert.equal(db.prepare('SELECT body FROM sample').get()?.body,'ficticio')
db.close()
JS
test "$(psql new -c 'SELECT enabled::integer, revision FROM wa_control.links')" = '0|2'
for table in wa_identity.sessions wa_identity.invites wa_control.oauth; do
  test "$(psql new -c "SELECT count(*) FROM $table")" = 0
done
test "$(podman exec -e PGPASSWORD=synthetic-app "$instance" psql -X -Atqw -U wa_app -d postgres \
  -c "SELECT id IS NOT NULL FROM wa.archive_info('prueba')")" = 't'
reader=$(psql new -c "SELECT login FROM wa.principals WHERE purpose='read'")
reader_password=$(printf 'c%.0s' {1..43})
test "$(podman exec -e PGPASSWORD="$reader_password" "$instance" psql -X -Atqw -U "$reader" -d postgres \
  -c 'SELECT body FROM wa.messages')" = 'Texto sintético'
echo 'Copia cifrada y restauración probadas con contraseñas distintas en PostgreSQL, una sesión SQLite y permisos revocados.'
