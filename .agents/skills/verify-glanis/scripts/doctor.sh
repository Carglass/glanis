#!/usr/bin/env bash
set -euo pipefail

# Read-only health, ownership, build-match, and auth check for a Glanis verification run.
#
# Requires: curl, git, and either `ss` (Linux) or `lsof` (macOS) for socket/PID inspection.
#
# Usage:
#   .agents/skills/verify-glanis/scripts/doctor.sh <run-id|path/to/instance.env>

if [[ $# -ne 1 || "$1" == "-h" || "$1" == "--help" ]]; then
  sed -n '3,9p' "$0" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=_lib.sh
source "$SCRIPT_DIR/_lib.sh"

CURRENT_ROOT="$(canonical_repo_root)"
resolve_run_target "$CURRENT_ROOT" "$1"

if [[ ! -f "$RESOLVED_INSTANCE_ENV" ]]; then
  echo "FAIL: instance.env not found at $RESOLVED_INSTANCE_ENV" >&2
  exit 1
fi

# shellcheck disable=SC1090
source "$RESOLVED_INSTANCE_ENV"

FAILURES=0
ok()   { echo "OK   $*"; }
fail() { echo "FAIL $*" >&2; FAILURES=$((FAILURES + 1)); }

check_service() {
  local name="$1"
  local pid="${2:-}"
  local port="${3:-}"
  local expected_start="${4:-}"

  if [[ -z "$pid" || -z "$port" ]]; then
    fail "$name: missing PID or port in instance.env"
    return
  fi

  if ! kill -0 "$pid" 2>/dev/null; then
    fail "$name: PID $pid is not running"
    return
  fi

  if [[ -n "$expected_start" ]]; then
    local actual_start
    actual_start="$(get_pid_start_token "$pid")"
    if [[ -z "$actual_start" ]]; then
      fail "$name: could not read start-time token for PID $pid"
      return
    elif [[ "$actual_start" != "$expected_start" ]]; then
      fail "$name: PID $pid start token ('$actual_start') differs from launch ('$expected_start'); PID was reused"
      return
    fi
  fi

  local cwd
  cwd="$(get_pid_cwd "$pid")"
  if [[ -z "$cwd" ]]; then
    fail "$name: could not determine cwd for PID $pid"
  elif [[ "$cwd" == "$CURRENT_ROOT" || "$cwd" == "$CURRENT_ROOT/"* ]]; then
    ok "$name: PID $pid alive in this checkout ($cwd)"
  else
    fail "$name: PID $pid cwd is '$cwd', outside this checkout '$CURRENT_ROOT'"
  fi

  local rc=0
  port_owned_by_pid "$port" "$pid" || rc=$?
  if [[ "$rc" -eq 0 ]]; then
    ok "$name: port $port is owned by PID $pid"
  elif [[ "$rc" -eq 2 ]]; then
    fail "$name: neither 'ss' nor 'lsof' is available to verify port $port ownership"
  else
    fail "$name: port $port is NOT owned by PID $pid"
  fi
}

# 1. Right checkout, commit, and uncommitted source digest
CURRENT_REV="$(git -C "$CURRENT_ROOT" rev-parse HEAD)"
CURRENT_DIGEST="$(compute_worktree_digest "$CURRENT_ROOT")"

if [[ "${REPO_ROOT:-}" == "$CURRENT_ROOT" ]]; then
  ok "checkout: instance matches current worktree ($CURRENT_ROOT)"
else
  fail "checkout: instance root '${REPO_ROOT:-unknown}' differs from current '$CURRENT_ROOT'"
fi

if [[ "${GIT_REV:-}" == "$CURRENT_REV" ]]; then
  ok "build: git HEAD matches launch revision ($CURRENT_REV)"
else
  fail "build: git HEAD ($CURRENT_REV) differs from launch revision (${GIT_REV:-unknown}); relaunch to verify current code"
fi

if [[ "${GIT_WORKTREE_DIGEST:-}" == "$CURRENT_DIGEST" ]]; then
  ok "build: uncommitted app/service/package state matches launch digest"
else
  fail "build: source files changed since launch (core runs without watch mode); relaunch to verify current edits"
fi

# 2. Processes, ports, and checkout ownership
check_service "core" "${CORE_PID:-}" "${CORE_PORT:-}" "${CORE_START:-}"
check_service "clinician-web" "${CLINICIAN_PID:-}" "${CLINICIAN_PORT:-}" "${CLINICIAN_START:-}"
if [[ -n "${PATIENT_PID:-}" || -n "${PATIENT_PORT:-}" ]]; then
  check_service "patient-mobile" "${PATIENT_PID:-}" "${PATIENT_PORT:-}" "${PATIENT_START:-}"
fi

# 3. Disposable data directory check
EXPECTED_DATA_DIR="$RESOLVED_RUN_DIR/data"
if [[ ! -L "$EXPECTED_DATA_DIR" && -d "$EXPECTED_DATA_DIR/node" ]]; then
  ok "data: isolated PGlite directory exists ($EXPECTED_DATA_DIR/node)"
else
  fail "data: expected isolated PGlite directory at $EXPECTED_DATA_DIR/node"
fi

# 4. Health, node identity, seeded auth, and proxy-to-this-core checks
EXPECTED_NODE_ID="${NODE_ID:-verify-$RESOLVED_RUN_ID}"

HEALTH_BODY="$(curl -fsS --max-time 3 "http://127.0.0.1:$CORE_PORT/v1/health" 2>/dev/null || true)"
if [[ "$HEALTH_BODY" == *'"ok":true'* ]]; then
  ok "core health: /v1/health returned ok=true"
else
  fail "core health: /v1/health did not return ok=true"
fi

DIR_BODY="$(curl -fsS --max-time 3 "http://127.0.0.1:$CORE_PORT/v1/directory" 2>/dev/null || true)"
if [[ "$DIR_BODY" == *"\"nodeId\":\"$EXPECTED_NODE_ID\""* ]]; then
  ok "core identity: /v1/directory returned nodeId=$EXPECTED_NODE_ID"
else
  fail "core identity: /v1/directory did not return nodeId=$EXPECTED_NODE_ID"
fi

SEED_BODY="$(curl -fsS --max-time 3 "http://127.0.0.1:$CORE_PORT/v1/dev/clinicians" 2>/dev/null || true)"
if [[ "$SEED_BODY" == *'"clin-okafor"'* && "$SEED_BODY" == *'"clin-brandt"'* && "$SEED_BODY" == *'"clin-moreau"'* ]]; then
  ok "seed: development clinicians present (Harbor Family Clinic & Northside Hospital)"
else
  fail "seed: /v1/dev/clinicians missing seeded clinicians (is GLANIS_DEV=1 set?)"
fi

OKAFOR_BODY="$(curl -fsS --max-time 3 -H "Authorization: Bearer dev-okafor" "http://127.0.0.1:$CORE_PORT/v1/me" 2>/dev/null || true)"
if [[ "$OKAFOR_BODY" == *'"Dr. Amara Okafor"'* ]]; then
  ok "auth: Bearer dev-okafor authenticates as Dr. Amara Okafor"
else
  fail "auth: Bearer dev-okafor failed /v1/me"
fi

BRANDT_BODY="$(curl -fsS --max-time 3 -H "Authorization: Bearer dev-brandt" "http://127.0.0.1:$CORE_PORT/v1/me" 2>/dev/null || true)"
if [[ "$BRANDT_BODY" == *'"Dr. Lucas Brandt"'* ]]; then
  ok "auth: Bearer dev-brandt authenticates as Dr. Lucas Brandt"
else
  fail "auth: Bearer dev-brandt failed /v1/me"
fi

PROXY_DIR_BODY="$(curl -fsS --max-time 3 "http://127.0.0.1:$CLINICIAN_PORT/v1/directory" 2>/dev/null || true)"
if [[ "$PROXY_DIR_BODY" == *"\"nodeId\":\"$EXPECTED_NODE_ID\""* ]]; then
  ok "clinician-web proxy: http://localhost:$CLINICIAN_PORT/v1/directory reaches nodeId=$EXPECTED_NODE_ID"
else
  fail "clinician-web proxy: /v1/directory through Vite did not reach nodeId=$EXPECTED_NODE_ID"
fi

PROVIDERS_BODY="$(curl -fsS --max-time 3 "http://127.0.0.1:$CLINICIAN_PORT/v1/auth/providers" 2>/dev/null || true)"
if [[ "$PROVIDERS_BODY" == *'"devLogin":true'* ]]; then
  ok "clinician-web sign-in: /v1/auth/providers through Vite offers development sign-in"
else
  fail "clinician-web sign-in: /v1/auth/providers through Vite does not offer development sign-in"
fi

if [[ -n "${PATIENT_PORT:-}" ]]; then
  PATIENT_HTML="$(curl -fsS --max-time 3 "http://127.0.0.1:$PATIENT_PORT/" 2>/dev/null || true)"
  if [[ "$PATIENT_HTML" == *"<title>Glanis</title>"* ]]; then
    ok "patient-mobile web: http://localhost:$PATIENT_PORT/ answers (verify browser bundle mount via preview_wait_for)"
  else
    fail "patient-mobile web: http://localhost:$PATIENT_PORT/ did not return Glanis HTML"
  fi
fi

if [[ "$FAILURES" -gt 0 ]]; then
  echo "Doctor FAILED with $FAILURES issue(s)." >&2
  exit 1
fi

echo "Doctor PASSED for run $RESOLVED_RUN_ID (node:$EXPECTED_NODE_ID core:$CORE_PORT clinician:$CLINICIAN_PORT${PATIENT_PORT:+ patient:$PATIENT_PORT})."
