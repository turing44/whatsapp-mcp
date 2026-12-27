#!/usr/bin/env bash
# Navegador móvil con PostgreSQL desechable y un receptor simulado.
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")/.."
: "${CHROMIUM_PATH:?Indica la ruta de Chromium.}"
engine=${WA_ENGINE:-podman}
image=docker.io/library/postgres:18-bookworm
test_dir=$(mktemp -d /tmp/wa-production-test.XXXXXXXX)
instance=
cleanup() {
  if [[ -n "$instance" ]]; then "$engine" stop -t 5 "$instance" >/dev/null 2>&1 || true; fi
  rm -rf -- "$test_dir"
}
trap cleanup EXIT
mkdir "$test_dir"/{pg,ipc}
instance=$("$engine" run -d --rm --pull=never --network=none --userns=keep-id \
  --user "$(id -u):$(id -g)" --tmpfs /var/lib/postgresql:rw,size=128m,mode=1777 \
  -v "$test_dir/pg:/var/run/postgresql:rw,z" \
  -e POSTGRES_PASSWORD=synthetic-admin -e POSTGRES_INITDB_ARGS=--auth-local=scram-sha-256 \
  "$image" -c listen_addresses=)
for i in {1..30}; do
  if "$engine" exec "$instance" sh -ec 'test "$(cat /proc/1/comm)" = postgres && pg_isready -q -U postgres'; then break; fi
  "$engine" container exists "$instance" || exit 1
  sleep 1
done
sql() {
  "$engine" exec -i -e PGPASSWORD=synthetic-admin "$instance" \
    psql -X -qw -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"
}
sql -c "CREATE ROLE wa_app LOGIN PASSWORD 'synthetic-app'"
for migration in db/postgres/[0-9][0-9][0-9]_*.sql; do sql <"$migration"; done
WA_PRODUCTION_TEST_DIR="$test_dir" timeout --kill-after=5s 110s node scripts/test-production.mjs
