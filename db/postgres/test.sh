#!/usr/bin/env bash
# Solo bases efímeras en memoria, sin red ni volúmenes del host.
set -euo pipefail
cd "$(dirname "$0")"
engine=${WA_ENGINE:-podman}
image=docker.io/library/postgres:18-bookworm
instances=()
cleanup() {
  for id in "${instances[@]}"; do
    "$engine" stop -t 5 "$id" >/dev/null || true
  done
}
trap cleanup EXIT
start_db() {
  instance=$("$engine" run -d --rm --network=none --tmpfs /var/lib/postgresql:rw,size=512m \
    "$image" sh -ec 'export POSTGRES_PASSWORD=$(cat /proc/sys/kernel/random/uuid)
      exec docker-entrypoint.sh postgres -c listen_addresses= -c max_connections=75')
  instances+=("$instance")
  for i in {1..60}; do
    if "$engine" exec "$instance" sh -ec 'test "$(cat /proc/1/comm)" = postgres && pg_isready -q -U postgres'; then return 0; fi
    sleep 1
  done
  echo 'PostgreSQL no ha arrancado.' >&2
  return 1
}
sql() { "$engine" exec -i "$instance" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"; }
start_db
sql -c 'SHOW server_version'
sql <001_archive.sql
sql <tests/roles.sql
sql <tests/fixtures.sql
"$engine" exec -i "$instance" sh -eu <<'SH'
seq 1 50 | xargs -P 50 -n 1 sh -ec '
  result=$(psql -XAt -U "reader_$1" -d postgres -v ON_ERROR_STOP=1 -c "
    SELECT count(*), count(*) FILTER (WHERE body IN (\$\$perfil-$1/casa\$\$,\$\$perfil-$1/pausado\$\$))
    FROM wa.messages")
  test "$result" = "2000|2000"
' sh
SH
echo '50 conexiones de lectura verificadas en paralelo sobre 150 000 mensajes.'
sql <tests/policies.sql
echo 'Correctos los permisos, la separación de cuentas, la deduplicación, la pausa y la revocación.'

# Las contraseñas y los roles globales no forman parte del volcado de una base de datos.
source_id=$instance
start_db
sql -c 'CREATE ROLE wa_owner NOLOGIN; CREATE ROLE wa_reader NOLOGIN; CREATE ROLE wa_receiver NOLOGIN'
sql <tests/roles.sql
"$engine" exec "$source_id" pg_dump -U postgres -Fc postgres |
  "$engine" exec -i "$instance" pg_restore -U postgres --single-transaction --exit-on-error -d postgres
test "$(sql -Atc 'SELECT count(*) FROM wa.messages')" = 150001
for pair in reader_1:0 reader_2:2000 unassigned:0; do
  test "$(sql -Atc "SET SESSION AUTHORIZATION ${pair%:*}; SELECT count(*) FROM wa.messages")" = "${pair#*:}"
done
echo 'Segunda instancia restaurada. Se conservan el contenido y la revocación.'
