#!/bin/sh
set -e

DATA_DIR="${DATA_DIR:-/app/data}"
SECRETS_FILE="$DATA_DIR/secrets.env"
DB_FILE="$DATA_DIR/9r-lite.sqlite"

mkdir -p "$DATA_DIR"

gen() {
  bun -e "import { randomBytes } from 'node:crypto'; console.log(randomBytes(32).toString('hex'))"
}

# Fill in whatever the operator left empty; values passed in or generated on an
# earlier run are never overwritten.
if [ -z "$JWT_SECRET" ] || [ -z "$APP_SECRET" ] || [ -z "$INITIAL_PASSWORD" ]; then
  ENV_JWT_SECRET="$JWT_SECRET"
  ENV_APP_SECRET="$APP_SECRET"
  ENV_INITIAL_PASSWORD="$INITIAL_PASSWORD"

  if [ -f "$SECRETS_FILE" ]; then
    . "$SECRETS_FILE"
  fi

  # Values passed in by the operator always win over the stored file.
  if [ -n "$ENV_JWT_SECRET" ]; then JWT_SECRET="$ENV_JWT_SECRET"; fi
  if [ -n "$ENV_APP_SECRET" ]; then APP_SECRET="$ENV_APP_SECRET"; fi
  if [ -n "$ENV_INITIAL_PASSWORD" ]; then INITIAL_PASSWORD="$ENV_INITIAL_PASSWORD"; fi

  umask 077
  generated=0

  if [ -z "$JWT_SECRET" ]; then
    JWT_SECRET=$(gen)
    generated=1
  fi

  # An existing database may hold secrets encrypted with the JWT_SECRET
  # fallback, so a separate APP_SECRET is only minted on a fresh install.
  if [ -z "$APP_SECRET" ] && [ ! -f "$DB_FILE" ]; then
    APP_SECRET=$(gen)
    generated=1
  fi

  if [ -z "$INITIAL_PASSWORD" ]; then
    INITIAL_PASSWORD=$(gen | cut -c1-24)
    generated=1
  fi

  if [ "$generated" = "1" ]; then
    {
      printf 'JWT_SECRET=%s\n' "$JWT_SECRET"
      if [ -n "$APP_SECRET" ]; then printf 'APP_SECRET=%s\n' "$APP_SECRET"; fi
      if [ -n "$INITIAL_PASSWORD" ]; then printf 'INITIAL_PASSWORD=%s\n' "$INITIAL_PASSWORD"; fi
    } > "$SECRETS_FILE"
    echo "[9deep-seek] generated secrets in $SECRETS_FILE"
  fi

  export JWT_SECRET APP_SECRET INITIAL_PASSWORD
fi

exec "$@"
