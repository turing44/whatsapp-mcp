#!/usr/bin/env bash
# Fuente y destino efímeros. Sin credenciales reales, red pública ni vinculaciones.
set -euo pipefail
umask 077
cd -- "$(dirname "$0")/.."
work=$(mktemp -d /tmp/wa-release.XXXXXXXX)
export WA_ENGINE=podman
project=$PWD
id="wa-test-$$"
src=$work/source
dst=$work/destination
cleanup(){
  local path
  for path in "$src" "$dst"; do
    if [[ -d $path/production-data ]]; then
      if [[ -f $path/production-data/.installation ]]; then
        WA_PROD_STACK="$id-${path##*/}" "$path/prod" parar || return 1
      else
        WA_PROD_STACK="$id-${path##*/}" bash "$path/prod-legacy" parar || return 1
      fi
    fi
  done
  podman unshare rm -rf -- "$work"
}
trap cleanup EXIT
for path in "$src" "$dst"; do
  mkdir "$path"
  cp -r prod .dockerignore Dockerfile.production Dockerfile.backup package*.json src db scripts "$path/"
done
export WA_PROD_STACK=$id-source
cd "$src"
if [[ ${WA_TEST_FROM_040:-0} == 1 ]]; then
  # Solo usa el lanzador anterior versionado y sus imágenes ya preparadas.
  git -C "$project" show f8fc952:prod >prod-legacy
  mkdir "$work/new-schema"
  mv db/postgres/00[5678]_*.sql "$work/new-schema/"
  bash prod-legacy configurar test.invalid
  bash prod-legacy iniciar
  mv "$work/new-schema"/*.sql db/postgres/
  ./prod actualizar
else
  ./prod preparar
  ./prod configurar test.invalid
  ./prod iniciar
fi
if WA_PROD_STACK="$id-otro" ./prod iniciar; then exit 1; fi
./prod estado
./prod actualizar
./prod corte
if ./prod iniciar; then exit 1; fi
./prod privacidad >"$work/current.json"
key="$src/production-data/keys/recovery.agekey"
copy=("$src"/production-data/backups/wa-migration-*.age)
test -s "${copy[0]}"
./prod verificar "${copy[0]}" "$key"
export WA_PROD_STACK=$id-destination
cd "$dst"
./prod preparar
./prod restaurar "${copy[0]}" "$key"
if ./prod iniciar; then exit 1; fi
./prod revisar "$work/current.json"
./prod iniciar
./prod estado
test -e production-data/checks/unpublished
test ! -e production-data/config/tunnel/token
echo 'Instalaciones independientes, actualización, corte, revisión y arranque privado verificados.'
