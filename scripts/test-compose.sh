#!/usr/bin/env bash
# Usa la imagen ya construida, un directorio temporal y un puerto local aleatorio.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
work=$(mktemp -d)
cp -r wa src compose.yaml config.example.json package*.json "$work/"
ln -s "$PWD/node_modules" "$work/node_modules"
cd "$work"
./wa init
./wa setup https://ejemplo.invalid
export WA_UID=0 WA_GID=0 WA_NETWORK=pasta
export WA_PORT=$(node -e "require('node:http').createServer().listen(0,'127.0.0.1',function(){console.log(this.address().port);this.close()})")
project="watest$$"
cleanup() {
  podman-compose -p "$project" logs mcp
  podman-compose -p "$project" down
}
trap cleanup EXIT
podman-compose -p "$project" up -d --no-build mcp
curl --silent --show-error --retry 8 --retry-delay 1 --retry-all-errors --fail "http://127.0.0.1:$WA_PORT/healthz" | grep '"ok":true'
test "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$WA_PORT/mcp")" = 401
echo 'MCP protegido en el contenedor. Sin acceso anónimo.'
