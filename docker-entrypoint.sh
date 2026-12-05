#!/bin/sh
set -e

DATA_DIR="${DATA_DIR:-/app/data}"
SECRETS_FILE="$DATA_DIR/secrets.env"

mkdir -p "$DATA_DIR"

if [ -z "$JWT_SECRET" ] && [ -z "$APP_SECRET" ]; then
  if [ ! -f "$SECRETS_FILE" ]; then
    umask 077
    JWT_SECRET=$(bun -e "import { randomBytes } from 'node:crypto'; console.log(randomBytes(32).toString('hex'))")
    APP_SECRET=$(bun -e "import { randomBytes } from 'node:crypto'; console.log(randomBytes(32).toString('hex'))")
    printf 'JWT_SECRET=%s\nAPP_SECRET=%s\n' "$JWT_SECRET" "$APP_SECRET" > "$SECRETS_FILE"
    echo "[9r-lite] generated secrets in $SECRETS_FILE"
  fi
  . "$SECRETS_FILE"
  export JWT_SECRET APP_SECRET
fi

exec "$@"
