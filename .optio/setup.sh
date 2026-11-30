#!/usr/bin/env bash
# Optio repo-init hook: runs once per pod (guarded by /workspace/.setup-complete).
# Idempotent: safe to re-run.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# Root deps (dashboard/gateway + open-sse).
if [ ! -d node_modules ] || [ package-lock.json -nt node_modules ]; then
  npm install --no-audit --no-fund
fi

# Test deps: tests/ is an independent package (vitest). Never use the hardcoded NODE_PATH script.
if [ ! -d tests/node_modules ] || [ tests/package.json -nt tests/node_modules ]; then
  (cd tests && npm install --no-audit --no-fund)
fi

# Optional Codex config (only when the Optio pod has router env wired in).
if [ -n "${OPENAI_API_KEY:-}" ] && [ -n "${ROUTER_BASE_URL:-}" ]; then
  CODEX_DIR="${CODEX_HOME:-$HOME/.codex}"
  mkdir -p "$CODEX_DIR"
  cat > "$CODEX_DIR/config.toml" <<TOML
model = "${ROUTER_COMBO_ALIAS:-coding-router}"
model_provider = "router"

[model_providers.router]
name = "9router"
base_url = "${ROUTER_BASE_URL}"
env_key = "OPENAI_API_KEY"
wire_api = "responses"
TOML
fi
echo "setup: ok"
