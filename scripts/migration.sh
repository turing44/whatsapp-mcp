#!/bin/sh
set -eu
set -o pipefail
umask 077
case "$1" in
  backup)
    # Solo se incluyen código, ajustes y datos del despliegue familiar.
    # El proyecto se copia en la imagen por una lista explícita de rutas.
    test -d /state/family-data
    for file in /state/family-data/archives/*/.lock /state/family-data/oauth/.auth-lock; do
      test -f "$file" || continue
      exec 9<"$file"
      flock -n 9 || { echo "Detén las capturas y el MCP antes de copiar." >&2; exit 1; }
    done
    tar --exclude='family-data/oauth/auth.sqlite*' --exclude='family-data/.creating.*' --exclude='family-data/.relink-*' --exclude='*/.mcp-active' --exclude='*/.*lock' --exclude='*.tmp' \
      -czf - -C /project . -C /state family-data | age -p -o /output/copia.age.part
    mv /output/copia.age.part /output/copia.age
    ;;
  restore)
    age -d /input/copia.age | tar -xzf - --no-same-owner -C /result
    test -x /result/familia
    test -d /result/family-data
    ;;
  *) exit 2 ;;
esac
