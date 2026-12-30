#!/usr/bin/env bash
# Se ejecuta desde ./wa con el bloqueo activo.
set -euo pipefail
umask 077
[[ -f private/config.json && -e /proc/$$/fd/9 ]] || { echo 'Usa ./wa init y ./wa backup.' >&2; exit 1; }
mkdir -p backups
file="backups/whatsapp-drive-$(date -u +%Y%m%dT%H%M%SZ).tar.gz.gpg"
# La entrada del cifrador procede de tar. La frase se lee desde la terminal.
options=(--pinentry-mode loopback --no-symkey-cache)
if [[ -t 0 ]]; then
    export GPG_TTY="$(tty)"
    # Con pinentry normal GPG pide dos veces la contraseña.
    options=(--no-symkey-cache)
else
    echo 'La contraseña se lee por la entrada estándar.' >&2
    exec 3<&0
    options+=(--batch --passphrase-fd 3)
fi
tar -czf - --exclude='private/.*lock' --exclude='private/mcp/.*' --exclude='private/mcp/demo-auth.sqlite*' \
    --exclude='private/.demo-*' --exclude='private/export' --exclude='*.tmp' \
    .gitignore .dockerignore Dockerfile Dockerfile.migration compose.yaml compose.family.yaml familia FAMILIA.md package.json package-lock.json config.example.json README.md PERSONAL.md LICENSE wa src test scripts private |
    gpg "${options[@]}" --symmetric --cipher-algo AES256 --output "$file.part"
mv --no-clobber "$file.part" "$file"
[[ ! -e "$file.part" ]]
printf 'Copia cifrada: %s\n' "$file"
