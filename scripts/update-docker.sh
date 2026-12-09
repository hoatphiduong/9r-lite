#!/bin/sh
# One-command update for Docker deployments. Run on the Docker host from
# anywhere; it pulls the source checkout and rebuilds the image with the
# new commit tag.
set -eu
cd "$(dirname "$0")/.."
git pull --ff-only
GIT_COMMIT=$(git rev-parse HEAD) docker compose up -d --build
