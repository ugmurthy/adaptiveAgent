#!/usr/bin/env sh
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
exec bun "$ROOT_DIR/scripts/smoke-release.ts" --npm
