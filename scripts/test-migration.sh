#!/usr/bin/env bash
# Usa datos ficticios en un directorio aislado y la caché local de npm.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
work=$(mktemp -d)
export GNUPGHOME="$work/gnupg"
mkdir "$GNUPGHOME" "$work/source"
cp -r .gitignore package*.json config.example.json wa README.md src scripts test "$work/source/"
ln -s "$PWD/node_modules" "$work/source/node_modules"
cd "$work/source"
./wa init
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
./wa import prueba "$work/demo.txt" | grep 'Mensajes nuevos: 0'
npm test
echo "Migración verificada con datos ficticios en $work"
