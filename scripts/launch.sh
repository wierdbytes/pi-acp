#!/usr/bin/env bash
#
# Convenience launcher for the headless pi ⇄ Buzz bridge (plan §11 "Final
# headless launch"):
#
#   Buzz Relay ──WS──→ buzz-acp ──ACP──→ pi-acp ──rpc──→ pi
#
# Usage:
#   scripts/launch.sh [buzz-acp args…]        # e.g. --agents 2
#
# Config comes from .env next to the repo root (see .env.example) or the
# parent environment. Parent environment wins over .env.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# --- load .env (parent env wins) --------------------------------------------
ENV_FILE="${PI_ACP_ENV_FILE:-$ROOT/.env}"
if [[ -f "$ENV_FILE" ]]; then
  # Remember which vars were already exported so the parent env keeps priority.
  _pre_env="$(mktemp)"
  export -p > "$_pre_env"
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
  # shellcheck disable=SC1090
  source "$_pre_env"   # re-apply parent env on top
  rm -f "$_pre_env"
  echo "[launch] loaded $ENV_FILE" >&2
fi

# --- defaults ---------------------------------------------------------------
BUZZ_REPO="${BUZZ_REPO:-$HOME/me/dev/buzz}"
export PATH="$BUZZ_REPO/target/release:$PATH"

export BUZZ_ACP_AGENT_COMMAND="${BUZZ_ACP_AGENT_COMMAND:-pi-acp}"
export PI_ACP_SKILLS="${PI_ACP_SKILLS:-$BUZZ_REPO/.agents/skills/sprout-cli}"

# --- preflight checks -------------------------------------------------------
fail() { echo "[launch] ERROR: $*" >&2; exit 1; }
warn() { echo "[launch] WARN:  $*" >&2; }
info() { echo "[launch] $*" >&2; }

[[ -n "${BUZZ_PRIVATE_KEY:-}" ]] \
  || fail "BUZZ_PRIVATE_KEY is not set (agent nsec/hex). Put it in $ROOT/.env"

if [[ -z "${BUZZ_RELAY_URL:-}" ]]; then
  warn "BUZZ_RELAY_URL not set — buzz-acp defaults to ws://localhost:3000"
fi
if [[ -z "${BUZZ_ACP_RESPOND_TO:-}" ]]; then
  warn "BUZZ_ACP_RESPOND_TO not set — defaults to owner-only (agent ignores everyone but its owner)"
fi

command -v buzz     >/dev/null || fail "buzz CLI not found (build: cargo build --release -p buzz-cli in $BUZZ_REPO)"
command -v buzz-acp >/dev/null || fail "buzz-acp not found (build: cargo build --release -p buzz-acp in $BUZZ_REPO)"

# pi-acp: prefer the linked binary; fall back to the local build.
if [[ "$BUZZ_ACP_AGENT_COMMAND" == "pi-acp" ]] && ! command -v pi-acp >/dev/null; then
  [[ -f "$ROOT/dist/index.js" ]] \
    || fail "pi-acp is not linked and $ROOT/dist is missing — run: npm run build && npm link"
  export BUZZ_ACP_AGENT_COMMAND="node"
  export BUZZ_ACP_AGENT_ARGS="$ROOT/dist/index.js,acp"
  info "pi-acp not on PATH — using node $ROOT/dist/index.js"
fi

# Skill sanity: pi silently skips missing skill paths, so check here.
IFS=',' read -ra _skills <<< "$PI_ACP_SKILLS"
for s in "${_skills[@]}"; do
  [[ -e "$s" ]] || warn "skill path does not exist: $s"
done

# --- summary ----------------------------------------------------------------
info "relay:      ${BUZZ_RELAY_URL:-ws://localhost:3000 (default)}"
info "key:        ${BUZZ_PRIVATE_KEY:0:8}…(masked)"
info "auth tag:   ${BUZZ_AUTH_TAG:+set}${BUZZ_AUTH_TAG:-none (direct membership)}"
info "respond to: ${BUZZ_ACP_RESPOND_TO:-owner-only (default)}"
info "agent cmd:  $BUZZ_ACP_AGENT_COMMAND ${BUZZ_ACP_AGENT_ARGS:-acp}"
info "pi skills:  $PI_ACP_SKILLS"
info "buzz bins:  $(command -v buzz-acp)"
info "starting buzz-acp $*"

exec buzz-acp "$@"
