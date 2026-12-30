#!/usr/bin/env bash
# Usa datos ficticios en un directorio aislado y la caché local de npm.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
work=$(mktemp -d)
export GNUPGHOME="$work/gnupg"
mkdir "$GNUPGHOME" "$work/source"
cp -r .gitignore .dockerignore Dockerfile Dockerfile.migration compose.yaml compose.family.yaml familia FAMILIA.md package*.json config.example.json wa README.md PERSONAL.md LICENSE src scripts test "$work/source/"
ln -s "$PWD/node_modules" "$work/source/node_modules"
cd "$work/source"
./wa init
./wa setup https://ejemplo.invalid
./wa revoke
sed -i 's/"mcp": false/"mcp": true/' private/config.json
printf '26/12/26, 10:00 - Bea: ejemplo de migración\n' > "$work/demo.txt"
./wa import prueba "$work/demo.txt"
./wa export
secret=$(node -p "require('node:crypto').randomBytes(32).toString('hex')")
printf '%s\n' "$secret" | ./wa backup
printf '%s\n' "$secret" | bash scripts/restore.sh backups/*.gpg "$work/restored"
cd "$work/restored"
test ! -e private/export
npm ci --offline --ignore-scripts --no-audit --no-fund
./wa export
cmp private/export/*.txt "$work"/source/private/export/*.txt
./wa show prueba 2026-12-26 | cmp - private/export/WA_prueba_2026-12-26.txt
cmp private/mcp/origin "$work/source/private/mcp/origin"
cmp private/mcp/auth.sqlite "$work/source/private/mcp/auth.sqlite"
node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
const c=new Client({name:'migracion',version:'1'})
await c.connect(new StdioClientTransport({command:'./wa',args:['mcp']}))
try {
  const result=await c.callTool({name:'get_messages',arguments:{chat:'prueba',from:'2026-12-26',to:'2026-12-26'}})
  const data=JSON.parse(result.content[0].text)
  assert.equal(data.demo,false)
  assert.equal(data.results[0].text,'ejemplo de migración')
} finally { await c.close() }
JS
./wa import prueba "$work/demo.txt" | grep 'Mensajes nuevos: 0'
npm test
echo "Migración verificada con datos ficticios en $work"
