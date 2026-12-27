#!/bin/sh
set -eu
set -o pipefail
umask 077
export LC_ALL=C

die() { printf '%s\n' "$*" >&2; exit 1; }
file() { [ -f "$1" ] && [ ! -L "$1" ] && [ -s "$1" ]; }
directory() { [ -d "$1" ] && [ ! -L "$1" ]; }
profile() {
  case "$1" in
    ''|[!a-z]*|*[!a-z0-9-]*) return 1 ;;
  esac
  [ "${#1}" -le 24 ]
}

# Solo se eliminan directorios y ficheros temporales creados en esta ejecución.
work=''
pending=''
cleanup() {
  [ -z "$pending" ] || rm -f -- "$pending"
  [ -z "$work" ] || rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

config_items='app/password app/secret app/settings.json'
transient_tables='wa_control.oauth wa_control.oauth_grants wa_control.oauth_client_revocations wa_identity.google_flows wa_identity.mfa_challenges wa_identity.mfa_enrollments wa_identity.sessions wa_identity.invites wa_identity.rate_limits'
session_files='session.sqlite outbox.sqlite'

valid_recipient() {
  file /backups/recipient &&
    [ "$(wc -l </backups/recipient)" -eq 1 ] &&
    grep -Eq '^age1[0-9a-z]{58}$' /backups/recipient &&
    printf '' | age -R /backups/recipient >/dev/null 2>&1
}

init_key() {
  directory /keys && directory /backups || die 'Faltan los directorios de clave y copias.'
  if ! file /keys/recovery.agekey; then
    [ ! -e /keys/recovery.agekey ] && [ ! -L /keys/recovery.agekey ] ||
      die 'El fichero de recuperación no es válido.'
    if valid_recipient; then
      printf '%s\n' 'Destinatario configurado. La clave privada puede mantenerse fuera de la VM.'
      return
    fi
    [ ! -e /backups/recipient ] && [ ! -L /backups/recipient ] ||
      die 'Destinatario inválido. Recupera la clave de su copia privada.'
    work=$(mktemp -d /keys/.key.XXXXXXXX)
    age-keygen -o "$work/recovery.agekey" 2>/dev/null || die 'Error al generar la clave.'
    mv -n "$work/recovery.agekey" /keys/recovery.agekey
    [ ! -e "$work/recovery.agekey" ] || die 'Ya existe una clave de recuperación.'
  fi
  receiver=$(age-keygen -y /keys/recovery.agekey 2>/dev/null) || die 'Clave de recuperación inválida.'
  if [ -e /backups/recipient ] || [ -L /backups/recipient ]; then
    file /backups/recipient && [ "$(cat /backups/recipient)" = "$receiver" ] ||
      die 'La clave privada no corresponde al destinatario existente.'
  else
    pending=$(mktemp /backups/.recipient.XXXXXXXX)
    printf '%s\n' "$receiver" >"$pending"
    mv -n "$pending" /backups/recipient
    [ ! -e "$pending" ] || die 'El destinatario ha cambiado durante la operación.'
  fi
  printf '%s\n' 'Clave disponible en /keys/recovery.agekey. Guarda una copia privada fuera de la VM.'
}

database() {
  file /config/admin-password || die 'Falta la contraseña administrativa de PostgreSQL.'
  unset PGSERVICE PGSERVICEFILE PGOPTIONS PGHOSTADDR PGAPPNAME
  export PGHOST=/run/postgresql PGPORT=5432 PGUSER=postgres PGDATABASE=postgres PGCONNECT_TIMEOUT=5
  PGPASSWORD=$(cat /config/admin-password)
  export PGPASSWORD
}

snapshot_sessions() {
  for folder in /sessions/*; do
    directory "$folder" || continue
    name=${folder##*/}
    profile "$name" || continue
    for db_file in $session_files; do
      source_db="$folder/$db_file"
      if [ ! -e "$source_db" ] && [ ! -L "$source_db" ]; then continue; fi
      file "$source_db" || die 'Archivo de sesión inválido.'
      mkdir -p "$work/sessions/$name"
      target_db="$work/sessions/$name/$db_file"
      # Una base WAL cerrada necesita un directorio escribible para recrear -shm.
      # Sin WAL, los ficheros principales estables se pueden copiar en el tmpfs privado.
      if ! sqlite3 -batch -bail -readonly "$source_db" '.timeout 15000' ".backup '$target_db'" >/dev/null 2>&1; then
        [ ! -e "$source_db-wal" ] && [ ! -e "$source_db-journal" ] || die 'Sesión SQLite en transición.'
        cp -- "$source_db" "$target_db" || die 'No se pudo copiar la sesión cerrada.'
        [ ! -e "$source_db-wal" ] && [ ! -e "$source_db-journal" ] && cmp -s "$source_db" "$target_db" ||
          die 'La sesión cambió durante la copia.'
      fi
      [ "$(sqlite3 -batch -bail "$target_db" 'PRAGMA quick_check;' 2>/dev/null)" = 'ok' ] ||
        die 'Una sesión SQLite no supera la comprobación.'
      if [ "$mode" = migration ] && [ "$db_file" = outbox.sqlite ]; then
        [ "$(sqlite3 -batch -bail -readonly "$target_db" 'SELECT count(*) FROM pending;' 2>/dev/null)" = 0 ] ||
          die 'El corte requiere que las colas de recepción estén vacías.'
      fi
    done
  done
}

rotate() {
  keep=${WA_BACKUP_KEEP:-24}
  case "$keep" in ''|*[!0-9]*) die 'WA_BACKUP_KEEP debe ser un entero.' ;; esac
  [ "$keep" -ge 2 ] && [ "$keep" -le 720 ] || die 'Conserva de 2 a 720 copias locales.'
  # El orden del globo coincide con el cronológico por el formato fijo en UTC.
  set -- /backups/wa-pg-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z.age
  extras=$(($# - keep))
  for old; do
    [ "$extras" -gt 0 ] || break
    file "$old" || continue
    rm -f -- "$old"
    extras=$((extras - 1))
  done
}

backup() {
  mode=$1
  directory /sessions && directory /backups && valid_recipient || die 'Faltan los volúmenes o el destinatario de age.'
  exec 9>/backups/.pg-backup.lock
  flock -n 9 || die 'Ya hay una copia en curso.'
  database
  work=$(mktemp -d /tmp/wa-pg.XXXXXXXX)
  mkdir -p "$work/config/app" "$work/config/tunnel" "$work/sessions"
  for name in $config_items; do
    file "/config/$name" || die 'Falta un fichero de configuración para la copia.'
    cp -- "/config/$name" "$work/config/$name"
  done
  if file /config/tunnel/token; then cp -- /config/tunnel/token "$work/config/tunnel/token"; fi

  # Capturar primero dispositivo y cola. Una confirmación en curso se reentrega
  # de forma idempotente o entra en el posterior volcado de PostgreSQL.
  snapshot_sessions
  started=$(date +%s)
  set -- --no-password --format=custom --file="$work/archive.dump" --exclude-table=public.wa_restore_state
  for table in $transient_tables; do set -- "$@" --exclude-table-data="$table"; done
  pg_dump "$@" >/dev/null 2>&1 || die 'No se pudo guardar PostgreSQL.'
  pg_restore --file=/dev/null "$work/archive.dump" 2>/dev/null || die 'El volcado de PostgreSQL no supera la comprobación.'
  # Los roles nuevos se crean de forma atómica junto con sus cuentas y no se
  # eliminan mientras el servicio está activo. Capturarlos después del volcado
  # incluye cualquier rol que referencie la instantánea de PostgreSQL.
  pg_dumpall --no-password --roles-only --quote-all-identifiers 2>/dev/null |
    sed -e '/^CREATE ROLE "postgres";$/d' -e '/^ALTER ROLE "postgres"[ ;]/d' >"$work/roles.sql" ||
    die 'No se pudieron guardar los roles PostgreSQL.'
  unset PGPASSWORD
  printf 'wa-pg-backup-3 %s %s\n' "$mode" "$started" >"$work/format"
  out="/backups/wa-$mode-$(date -u +%Y%m%dT%H%M%SZ).age"
  pending=$(mktemp /backups/.copy.XXXXXXXX)
  tar -czf - -C "$work" format archive.dump roles.sql config sessions | age -R /backups/recipient >"$pending" ||
    die 'No se pudo cifrar la copia.'
  sync -f "$pending"
  mv -n -- "$pending" "$out"
  [ ! -e "$pending" ] || die 'Ya existe una copia para esta hora.'
  sync -f /backups
  if [ "$mode" = pg ]; then rotate; fi
  if directory /checks; then
    stamp=$(date +%s)
    size=$(wc -c <"$out")
    digest=$(sha256sum "$out")
    printf '%s %s %s %s\n' "$stamp" "${out##*/}" "$size" "${digest%% *}" > /checks/last-artifact.new
    mv -fT /checks/last-artifact.new /checks/last-artifact
    printf '%s\n' "$stamp" >/checks/last.new
    mv -fT /checks/last.new /checks/last
    sync -f /checks
  fi
  printf 'Copia cifrada creada en %s\n' "$out"
}

known_archive_entries() {
  tar -tvzf - --numeric-owner --quoting-style=escape | awk '
    NF != 6 || seen[$6]++ { exit 1 }
    /^d/ {
      if ($6 !~ /^(config\/(app\/|tunnel\/)?|sessions\/([a-z][a-z0-9-]*\/)?)$/) exit 1
      next
    }
    /^-/ {
      if ($6 !~ /^(format|roles[.]sql|archive[.]dump|config\/(admin-password|app\/(password|secret|settings[.]json)|tunnel\/token)|sessions\/[a-z][a-z0-9-]*\/(session|outbox)[.]sqlite)$/) exit 1
      next
    }
    { exit 1 }
    END { if (!seen["format"] || !seen["roles.sql"] || !seen["archive.dump"]) exit 1 }
  '
}

psql_admin() { psql -X -w -q -v ON_ERROR_STOP=1 "$@"; }

# El estado SQL se confirma en la misma transacción que el archivo. La copia
# cifrada se usa de nuevo para reproducir una publicación de ficheros interrumpida.
restore_file() {
  if [ -e "$2" ] || [ -L "$2" ]; then
    file "$2" && cmp -s -- "$1" "$2" || die 'Un fichero de destino no coincide con la copia.'
    return
  fi
  pending="$2.wa-restore"
  [ ! -L "$pending" ] || die 'Fichero temporal inválido.'
  cp -- "$1" "$pending"
  sync -f "$pending"
  mv -nT -- "$pending" "$2"
  [ ! -e "$pending" ] || die 'Cambió un fichero de destino.'
  pending=''
}

restore_sql() {
  ready=$(psql_admin -Atc "SELECT
    NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname NOT IN ('information_schema','public'))
    AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname NOT LIKE 'pg_%' AND rolname NOT IN ('postgres','wa_app'))
    AND NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid WHERE n.nspname='public')" 2>/dev/null) ||
    die 'No se pudo comprobar PostgreSQL de destino.'
  [ "$ready" = 't' ] || die 'La restauración requiere un PostgreSQL vacío.'
  existing_app=$(psql_admin -Atc "SELECT EXISTS(SELECT FROM pg_roles WHERE rolname='wa_app')" 2>/dev/null) ||
    die 'No se pudo comprobar el rol de aplicación.'

  # Compatibilidad con copias v1 que incluyen la configuración del rol postgres.
  set -- -e '/^CREATE ROLE "postgres";$/d' -e '/^ALTER ROLE "postgres"[ ;]/d'
  if [ "$existing_app" = 't' ]; then set -- "$@" -e '/^CREATE ROLE "wa_app";$/d'; fi
  (
    set -e
    printf '%s\n' 'BEGIN;'
    sed "$@" "$work/roles.sql" || exit 1
    pg_restore --file=- "$work/archive.dump" || exit 1
    # Las tablas presentes dependen de la versión con la que se creó la copia.
    cat <<'SQL'
DO $$ DECLARE relations text; BEGIN
SELECT string_agg(ref::regclass::text, ', ') INTO relations FROM (VALUES
SQL
    separator=''
    for table in $transient_tables; do
      printf "%s (to_regclass('%s'))" "$separator" "$table"
      separator=','
    done
    cat <<'SQL'
) AS tables(ref);
EXECUTE 'TRUNCATE ' || relations;
END $$;
UPDATE wa_control.links SET enabled=false, revision=revision+1;
DO $$ BEGIN
  IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema='wa_control'
             AND table_name='links' AND column_name='receiver_id') THEN
    UPDATE wa_control.links SET receiver_id=NULL, receiver_verified=false;
  END IF;
END $$;
CREATE TABLE public.wa_restore_state(digest text PRIMARY KEY, source_id text NOT NULL, started bigint NOT NULL, purpose text NOT NULL);
SQL
    printf "INSERT INTO public.wa_restore_state VALUES ('%s','%s',%s,'%s');\n" "$archive_hash" "$source_id" "$started" "$purpose"
    printf '%s\n' 'COMMIT;'
  ) 2>/dev/null | psql_admin -f - >/dev/null 2>&1 ||
    die 'Falló la restauración de PostgreSQL. Revisa la versión y que la base esté vacía.'
}

restore() {
  file /input/copy.age && file /keys/recovery.agekey || die 'Faltan la copia y su clave privada.'
  directory /config/app && directory /config/tunnel && directory /sessions || die 'Perfiles y configuración de destino incompletos.'
  database

  archive_hash=$(sha256sum /input/copy.age)
  archive_hash=${archive_hash%% *}
  work=$(mktemp -d /tmp/wa-restore.XXXXXXXX)
  age -d -i /keys/recovery.agekey /input/copy.age | known_archive_entries ||
    die 'Copia cifrada inválida o no reconocida.'
  age -d -i /keys/recovery.agekey /input/copy.age |
    tar -xzf - --no-same-owner --keep-old-files -C "$work" ||
    die 'No se pudo abrir la copia.'
  read -r version purpose started extra <"$work/format"
  case "$version" in
    wa-pg-backup-1|wa-pg-backup-2) started=0; purpose=legacy ;;
    wa-pg-backup-3)
      case "$purpose" in migration|pg|update) ;; *) die 'Tipo de copia inválido.' ;; esac
      printf '%s\n' "$started" | grep -Eq '^[0-9]{10}$' || die 'Fecha de copia inválida.'
      ;;
    *) die 'Formato de copia no compatible.' ;;
  esac
  file "$work/archive.dump" && file "$work/roles.sql" || die 'La copia de PostgreSQL está incompleta.'
  for name in $config_items; do
    file "$work/config/$name" || die 'La copia no contiene la configuración de aplicación.'
  done
  for folder in "$work"/sessions/*; do
    directory "$folder" || continue
    name=${folder##*/}
    profile "$name" || die 'Sesión incorrecta en la copia.'
    found=0
    for db_file in $session_files; do
      archived="$folder/$db_file"
      if [ ! -e "$archived" ]; then continue; fi
      file "$archived" || die 'Sesión incorrecta en la copia.'
      [ "$(sqlite3 -batch -bail -readonly "$archived" 'PRAGMA quick_check;' 2>/dev/null)" = 'ok' ] ||
        die 'Una sesión SQLite no supera la comprobación.'
      found=1
    done
    [ "$found" = 1 ] || die 'Sesión incompleta en la copia.'
  done
  [ "$(sha256sum /input/copy.age | cut -d ' ' -f1)" = "$archive_hash" ] ||
    die 'La copia ha cambiado durante la restauración.'

  source_id=$(sha256sum "$work/config/app/secret")
  source_id=${source_id%% *}
  committed=$(psql_admin -Atc "SELECT to_regclass('public.wa_restore_state') IS NOT NULL" 2>/dev/null) ||
    die 'No se pudo comprobar PostgreSQL de destino.'
  if [ "$committed" = f ]; then
    restore_sql
  else
    [ "$(psql_admin -Atc 'SELECT digest FROM public.wa_restore_state' 2>/dev/null)" = "$archive_hash" ] ||
      die 'Reanuda con la misma copia cifrada.'
  fi

  for name in $config_items; do restore_file "$work/config/$name" "/config/$name"; done
  if file "$work/config/tunnel/token"; then restore_file "$work/config/tunnel/token" /config/tunnel/token; fi
  for folder in "$work"/sessions/*; do
    directory "$folder" || continue
    target="/sessions/${folder##*/}"
    [ ! -L "$target" ] || die 'Directorio de sesión de destino inválido.'
    mkdir -p "$target"
    for db_file in $session_files; do
      if file "$folder/$db_file"; then restore_file "$folder/$db_file" "$target/$db_file"; fi
    done
  done
  sync -f /config
  sync -f /sessions
  [ "$(psql_admin -Atc 'SELECT count(*) FROM wa_control.links WHERE enabled' 2>/dev/null)" = 0 ] ||
    die 'Se esperaba que todas las cuentas restauradas estuvieran en pausa.'
  PGUSER=wa_app PGPASSWORD=$(cat /config/app/password) psql_admin -c 'SELECT count(*) FROM wa_control.links' >/dev/null 2>&1 ||
    die 'No se pudo validar el acceso de la aplicación a PostgreSQL.'
  printf '%s\n' 'Restauración verificada. Las conexiones están en pausa y necesitan una autorización nueva.'
}

# La web solo recibe una constancia reciente de verificación, nunca el volumen de copias.
verify_artifact() {
  read -r taken artifact size expected extra </checks/last-artifact || return 1
  [ -z "$extra" ] && printf '%s\n' "$artifact" | grep -Eq '^wa-(pg|migration|update)-[0-9]{8}T[0-9]{6}Z[.]age$' || return 1
  file "/backups/$artifact" && [ "$(stat -c %s "/backups/$artifact")" = "$size" ] || return 1
  actual=$(sha256sum "/backups/$artifact") || return 1
  [ "${actual%% *}" = "$expected" ] || return 1
  printf '%s %s\n' "$(date +%s)" "$expected" > /checks/verified.new
  mv -fT /checks/verified.new /checks/verified
}

case "${1:-}" in
  init-key) init_key ;;
  once) backup pg ;;
  verify) verify_artifact ;;
  cut) backup migration ;;
  pre-update) backup update ;;
  restore) restore ;;
  loop)
    interval=${WA_BACKUP_INTERVAL:-3600}
    case "$interval" in ''|*[!0-9]*) die 'WA_BACKUP_INTERVAL debe ser un entero.' ;; esac
    [ "$interval" -ge 300 ] && [ "$interval" -le 86400 ] || die 'Programa copias cada 300 a 86400 segundos.'
    while :; do
      start=$(date +%s)
      if ! "$0" once; then printf '%s\n' 'La copia programada ha fallado.' >&2; fi
      while :; do
        if ! verify_artifact; then
          rm -f /checks/verified
          printf '%s\n' 'No se pudo comprobar la última copia.' >&2
        fi
        remaining=$((start + interval - $(date +%s)))
        [ "$remaining" -gt 0 ] || break
        if [ "$remaining" -gt 300 ]; then remaining=300; fi
        sleep "$remaining" &
        wait $!
      done
    done
    ;;
  *) die 'Uso: pg-backup init-key|once|cut|pre-update|loop|restore' ;;
esac
