#!/usr/bin/env bash
# PostgreSQL efímero. Solo acepta la conexión local creada en este mismo ensayo.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
work=$(mktemp -d /tmp/wa-storage.XXXXXXXX)
trap 'if [[ -n ${container:-} ]]; then podman stop -t 5 "$container" >/dev/null || true; fi; rmdir "$work" || true' EXIT
container=$(podman run --rm --pull=never -d --network=none --userns=keep-id --user "$(id -u):$(id -g)" \
  --tmpfs /var/lib/postgresql:rw,size=192m,mode=1777 -v "$work:/var/run/postgresql:rw,z" \
  -e POSTGRES_PASSWORD=temporary-admin -e POSTGRES_INITDB_ARGS=--auth-local=scram-sha-256 \
  docker.io/library/postgres:18-bookworm -c listen_addresses=)
for i in {1..45}; do
  if podman exec "$container" sh -ec 'test "$(cat /proc/1/comm)" = postgres && pg_isready -q -U postgres'; then break; fi
  sleep 1
done
test -S "$work/.s.PGSQL.5432"
PGHOST="$work" PGPORT=5432 PGPASSWORD=temporary-admin WA_PG_ARCHIVE_TEST=temporary-container \
  node --test --test-isolation=none test/pg-archive.test.js
podman exec -i -e PGPASSWORD=temporary-admin "$container" psql -qXw -v ON_ERROR_STOP=1 -U postgres -d postgres <db/postgres/003_identity.sql
WA_IDENTITY_TEST_DATABASE="postgresql://wa_app:temporary-test-app@localhost/postgres?host=$work" \
  node --test --test-isolation=none test/identity.test.js
