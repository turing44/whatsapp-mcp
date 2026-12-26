#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $# == 2 && -f "$1" ]] || { echo 'Uso: bash restore.sh COPIA DESTINO_NUEVO' >&2; exit 1; }
[[ ! -e "$2" && ! -L "$2" ]] || { echo 'El destino ya existe.' >&2; exit 1; }
stage=$(mktemp -d -- "$2.partial.XXXXXXXX")
options=(--no-symkey-cache)
if [[ -t 0 ]]; then
    export GPG_TTY="$(tty)"
else
    options+=(--batch --pinentry-mode loopback --passphrase-fd 0)
fi
# Descifrar únicamente copias propias y de confianza.
gpg "${options[@]}" --decrypt -- "$1" |
    tar --extract --gzip --no-same-owner --directory "$stage"
[[ -f "$stage/wa" && -f "$stage/private/config.json" ]]
mv -T --no-clobber -- "$stage" "$2"
[[ ! -d "$stage" ]]
echo 'Restauración completada. Ejecuta npm ci --ignore-scripts y npm test en el destino.'
