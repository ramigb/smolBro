#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bash "$ROOT_DIR/scripts/install-llama-cpp.sh"
bash "$ROOT_DIR/scripts/pull-local-models.sh"

exec bun run "$ROOT_DIR/src/server.ts"
