#!/usr/bin/env bash
set -euo pipefail

# Read-only health, ownership, build-match, and auth check for a Glanis verification run.
#
# Usage:
#   .agents/skills/verify-glanis/scripts/doctor.sh <run-id|path/to/instance.env>

if [[ $# -ne 1 || "$1" == "-h" || "$1" == "--help" ]]; then
  sed -n '3,7p' "$0" >&2
  exit 2
fi

CURRENT_ROOT="$(git rev-parse --show-toplevel)"
ARG="$1"
if [[ -f "$ARG" ]]; then
  INSTANCE_ENV="$ARG"
else
  INSTANCE_ENV="$CURRENT_ROOT/.verify-artifacts/$ARG/instance.env"
fi

if [[ ! -f "$INSTANCE_ENV" ]]; then
  echo "FAIL: instance.env not found at $INSTANCE_ENV" >&2
  exit 1
fi

# shellcheck disable=SC1090
source "$INSTANCE_ENV"

FAILURES=0
ok()   { echo "OK   $*"; }
fail() { echo "FAIL $*" >&2; FAILURES=$((FAILURES + 1)); }

get_pid_cwd() {
  local pid="$1"
  if [[ -L "/proc/$pid/cwd" ]]; then
    readlink -f "/proc/$pid/cwd"
  elif command -v lsof >/dev/null 2>&1; then
    lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1
  else
    echo ""
  fi
}

port_owned_by_pid() {
  local port="$1"
  local pid="$2"
  if command -v ss >/dev/null 2>&1; then
    ss -tlnp 2>/dev/null | grep -E "[:.]${port}[[:space:]]" | grep -q "pid=${pid},"
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$port" -sTCP:LISTEN -Fp 2>/dev/null | grep -qx "p${pid}"
  else
    return 1
  fi
}

check_service() {
  local name="$1"
  local pid="$2"
  local port="$3"

  if ! kill -0 "$pid" 2>/dev/null; then
    fail "$name: PID $pid is not running"
    return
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

  if port_owned_by_pid "$port" "$pid"; then
    ok "$name: port $port is owned by PID $pid"
  else
    fail "$name: port $port is NOT owned by PID $pid"
  fi
}

# 1. Right checkout & build revision
CURRENT_REV="$(git -C "$CURRENT_ROOT" rev-parse HEAD)"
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

# 2. Processes, ports, and checkout ownership
check_service "core" "$CORE_PID" "$CORE_PORT"
check_service "clinician-web" "$CLINICIAN_PID" "$CLINICIAN_PORT"
if [[ -n "${PATIENT_PID:-}" ]]; then
  check_service "patient-mobile" "$PATIENT_PID" "$PATIENT_PORT"
fi

# 3. Disposable data directory check
if [[ -d "${DATA_DIR:-}/node" ]]; then
  ok "data: isolated PGlite directory exists ($DATA_DIR/node)"
else
  fail "data: expected isolated PGlite directory at ${DATA_DIR:-}/node"
fi

# 4. Health, auth, and proxy checks
if curl -fsS --max-time 3 "http://127.0.0.1:$CORE_PORT/v1/health" | grep -q '"ok":true'; then
  ok "core health: /v1/health returned ok=true"
else
  fail "core health: /v1/health did not return ok=true"
fi

if curl -fsS --max-time 3 "http://127.0.0.1:$CORE_PORT/v1/dev/clinicians" | grep -q '"dev-okafor"' \
  && curl -fsS --max-time 3 "http://127.0.0.1:$CORE_PORT/v1/dev/clinicians" | grep -q '"dev-brandt"'; then
  ok "seed: development clinicians present (Harbor Family Clinic & Northside Hospital)"
else
  fail "seed: /v1/dev/clinicians missing seeded clinicians (is GLANIS_DEV=1 set?)"
fi

if curl -fsS --max-time 3 -H "Authorization: Bearer dev-okafor" "http://127.0.0.1:$CORE_PORT/v1/me" | grep -q '"Dr. Amara Okafor"'; then
  ok "auth: Bearer dev-okafor authenticates as Dr. Amara Okafor"
else
  fail "auth: Bearer dev-okafor failed /v1/me"
fi

if curl -fsS --max-time 3 -H "Authorization: Bearer dev-brandt" "http://127.0.0.1:$CORE_PORT/v1/me" | grep -q '"Dr. Lucas Brandt"'; then
  ok "auth: Bearer dev-brandt authenticates as Dr. Lucas Brandt"
else
  fail "auth: Bearer dev-brandt failed /v1/me"
fi

if curl -fsS --max-time 3 "http://127.0.0.1:$CLINICIAN_PORT/v1/health" | grep -q '"ok":true'; then
  ok "clinician-web proxy: http://localhost:$CLINICIAN_PORT/v1/health reaches core"
else
  fail "clinician-web proxy: /v1/health through Vite failed"
fi

if [[ -n "${PATIENT_PORT:-}" ]]; then
  if curl -fsS --max-time 3 "http://127.0.0.1:$PATIENT_PORT/" | grep -q "<title>Glanis</title>"; then
    ok "patient-mobile web: http://localhost:$PATIENT_PORT/ answers"
  else
    fail "patient-mobile web: http://localhost:$PATIENT_PORT/ did not return Glanis HTML"
  fi
fi

if [[ "$FAILURES" -gt 0 ]]; then
  echo "Doctor FAILED with $FAILURES issue(s)." >&2
  exit 1
fi

echo "Doctor PASSED for run $RUN_ID (core:$CORE_PORT clinician:$CLINICIAN_PORT${PATIENT_PORT:+ patient:$PATIENT_PORT})."
