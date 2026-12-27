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
config_stage=''
session_stage=''
cleanup() {
  [ -z "$pending" ] || rm -f -- "$pending"
  [ -z "$work" ] || rm -rf -- "$work"
  [ -z "$config_stage" ] || rm -rf -- "$config_stage"
  [ -z "$session_stage" ] || rm -rf -- "$session_stage"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

config_items='app/password app/secret app/settings.json'
transient_tables='wa_control.oauth wa_identity.google_flows wa_identity.mfa_challenges wa_identity.mfa_enrollments wa_identity.sessions wa_identity.invites wa_identity.rate_limits'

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
    source_db="$folder/session.sqlite"
    [ -e "$source_db" ] || continue
    [ -f "$source_db" ] && [ ! -L "$source_db" ] || die 'Archivo de sesión inválido.'
    mkdir "$work/sessions/$name"
    target_db="$work/sessions/$name/session.sqlite"
    # La API .backup toma una copia consistente de la base abierta con SQLite.
    sqlite3 -batch -bail -readonly "$source_db" '.timeout 15000' ".backup '$target_db'" >/dev/null 2>&1 ||
      die 'No se pudo copiar una sesión SQLite.'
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
  directory /sessions && directory /backups && valid_recipient || die 'Faltan los volúmenes o el destinatario de age.'
  exec 9>/backups/.pg-backup.lock
  flock -n 9 || die 'Ya hay una copia en curso.'
  database
  work=$(mktemp -d /tmp/wa-pg.XXXXXXXX)
  mkdir -p "$work/config/app" "$work/config/tunnel" "$work/sessions"
  for name in admin-password $config_items; do
    file "/config/$name" || die 'Falta un fichero de configuración para la copia.'
    cp -- "/config/$name" "$work/config/$name"
  done
  if file /config/tunnel/token; then cp -- /config/tunnel/token "$work/config/tunnel/token"; fi

  set -- --no-password --format=custom --file="$work/archive.dump"
  for table in $transient_tables; do set -- "$@" --exclude-table-data="$table"; done
  pg_dump "$@" >/dev/null 2>&1 || die 'No se pudo guardar PostgreSQL.'
  # Los roles nuevos se crean de forma atómica junto con sus cuentas y no se
  # eliminan mientras el servicio está activo. Capturarlos después del volcado
  # incluye cualquier rol que referencie la instantánea de PostgreSQL.
  pg_dumpall --no-password --roles-only --quote-all-identifiers >"$work/roles.sql" 2>/dev/null ||
    die 'No se pudieron guardar los roles PostgreSQL.'
  unset PGPASSWORD
  snapshot_sessions
  printf '%s\n' 'wa-pg-backup-1' >"$work/format"
  out="/backups/wa-pg-$(date -u +%Y%m%dT%H%M%SZ).age"
  pending=$(mktemp /backups/.copy.XXXXXXXX)
  tar -czf - -C "$work" format archive.dump roles.sql config sessions | age -R /backups/recipient >"$pending" ||
    die 'No se pudo cifrar la copia.'
  mv -n -- "$pending" "$out"
  [ ! -e "$pending" ] || die 'Ya existe una copia para esta hora.'
  rotate
  if directory /checks; then
    date +%s > /checks/last.new
    mv -fT /checks/last.new /checks/last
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
      if ($6 !~ /^(format|roles[.]sql|archive[.]dump|config\/(admin-password|app\/(password|secret|settings[.]json)|tunnel\/token)|sessions\/[a-z][a-z0-9-]*\/session[.]sqlite)$/) exit 1
      next
    }
    { exit 1 }
    END { if (!seen["format"] || !seen["roles.sql"] || !seen["archive.dump"]) exit 1 }
  '
}

psql_admin() { psql -X -w -q -v ON_ERROR_STOP=1 "$@"; }

restore() {
  file /input/copy.age && file /keys/recovery.agekey || die 'Faltan la copia y su clave privada.'
  directory /config/app && directory /config/tunnel && directory /sessions || die 'Perfiles y configuración de destino incompletos.'
  database
  # Esta operación solo se realiza en un clúster nuevo. Se permite que el
  # arranque inicial ya haya creado el rol de aplicación.
  ready=$(psql_admin -Atc "SELECT
    NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname NOT IN ('information_schema','public'))
    AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname NOT LIKE 'pg_%' AND rolname NOT IN ('postgres','wa_app'))
    AND NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid WHERE n.nspname='public')" 2>/dev/null) ||
    die 'No se pudo comprobar PostgreSQL de destino.'
  [ "$ready" = 't' ] || die 'La restauración requiere un PostgreSQL vacío.'
  existing_app=$(psql_admin -Atc "SELECT EXISTS(SELECT FROM pg_roles WHERE rolname='wa_app')" 2>/dev/null) ||
    die 'No se pudo comprobar el rol de aplicación.'

  work=$(mktemp -d /tmp/wa-restore.XXXXXXXX)
  age -d -i /keys/recovery.agekey /input/copy.age | known_archive_entries ||
    die 'Copia cifrada inválida o no reconocida.'
  age -d -i /keys/recovery.agekey /input/copy.age |
    tar -xzf - --no-same-owner --keep-old-files -C "$work" ||
    die 'No se pudo abrir la copia.'
  [ "$(cat "$work/format")" = 'wa-pg-backup-1' ] || die 'Formato de copia no compatible.'
  file "$work/archive.dump" && file "$work/roles.sql" || die 'La copia de PostgreSQL está incompleta.'

  config_stage=$(mktemp -d /config/.restore.XXXXXXXX)
  session_stage=$(mktemp -d /sessions/.restore.XXXXXXXX)
  mkdir "$config_stage/app" "$config_stage/tunnel"
  for name in $config_items; do
    file "$work/config/$name" || die 'La copia no contiene la configuración de aplicación.'
    cp -- "$work/config/$name" "$config_stage/$name"
  done
  if file "$work/config/tunnel/token"; then cp -- "$work/config/tunnel/token" "$config_stage/tunnel/token"; fi
  for folder in "$work"/sessions/*; do
    directory "$folder" || continue
    name=${folder##*/}
    profile "$name" && file "$folder/session.sqlite" || die 'Sesión incorrecta en la copia.'
    [ ! -e "/sessions/$name" ] && [ ! -L "/sessions/$name" ] || die 'El destino ya tiene sesiones del perfil.'
    [ "$(sqlite3 -batch -bail -readonly "$folder/session.sqlite" 'PRAGMA quick_check;' 2>/dev/null)" = 'ok' ] ||
      die 'Una sesión SQLite no supera la comprobación.'
    mkdir "$session_stage/$name"
    cp -- "$folder/session.sqlite" "$session_stage/$name/session.sqlite"
  done

  # No se restaura ni modifica el usuario postgres del clúster nuevo.
  set -- -e '/^CREATE ROLE "postgres";$/d' -e '/^ALTER ROLE "postgres"[ ;]/d'
  if [ "$existing_app" = 't' ]; then set -- "$@" -e '/^CREATE ROLE "wa_app";$/d'; fi
  (
    set -e
    printf '%s\n' 'BEGIN;'
    sed "$@" "$work/roles.sql" || exit 1
    pg_restore --file=- "$work/archive.dump" || exit 1
    printf '%s\n' 'TRUNCATE wa_control.oauth, wa_identity.google_flows, wa_identity.mfa_challenges,
      wa_identity.mfa_enrollments, wa_identity.sessions, wa_identity.invites, wa_identity.rate_limits;'
    printf '%s\n' 'UPDATE wa_control.links SET enabled=false, revision=revision+1;'
    printf '%s\n' 'COMMIT;'
  ) 2>/dev/null | psql_admin -f - >/dev/null 2>&1 ||
    die 'Falló la restauración de PostgreSQL. Revisa la versión y que la base esté vacía.'
  unset PGPASSWORD

  for name in $config_items; do mv -fT -- "$config_stage/$name" "/config/$name"; done
  if file "$config_stage/tunnel/token"; then mv -fT -- "$config_stage/tunnel/token" /config/tunnel/token; fi
  for folder in "$session_stage"/*; do
    directory "$folder" || continue
    mv -nT -- "$folder" "/sessions/${folder##*/}"
    [ ! -e "$folder" ] || die 'El destino ya tiene sesiones del perfil.'
  done
  printf '%s\n' 'Restauración verificada. Las conexiones están en pausa y necesitan una autorización nueva.'
}

case "${1:-}" in
  init-key) init_key ;;
  once) backup ;;
  restore) restore ;;
  loop)
    interval=${WA_BACKUP_INTERVAL:-3600}
    case "$interval" in ''|*[!0-9]*) die 'WA_BACKUP_INTERVAL debe ser un entero.' ;; esac
    [ "$interval" -ge 300 ] && [ "$interval" -le 86400 ] || die 'Programa copias cada 300 a 86400 segundos.'
    while :; do
      start=$(date +%s)
      if ! "$0" once; then printf '%s\n' 'La copia programada ha fallado.' >&2; fi
      remaining=$((start + interval - $(date +%s)))
      if [ "$remaining" -lt 1 ]; then remaining=1; fi
      sleep "$remaining" &
      wait $!
    done
    ;;
  *) die 'Uso: pg-backup init-key|once|loop|restore' ;;
esac
