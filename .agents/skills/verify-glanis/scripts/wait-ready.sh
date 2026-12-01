#!/usr/bin/env bash
set -euo pipefail

# Wait until a backgrounded launch.sh run writes its ready sentinel and passes doctor.sh.
# Fails fast if launch.sh writes launch.failed or its launcher PID exits before becoming ready.
#
# Usage:
#   .agents/skills/verify-glanis/scripts/wait-ready.sh <run-id> [timeout-seconds]

if [[ $# -lt 1 || $# -gt 2 || "$1" == "-h" || "$1" == "--help" ]]; then
  sed -n '3,8p' "$0" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=_lib.sh
source "$SCRIPT_DIR/_lib.sh"

REPO_ROOT="$(canonical_repo_root)"
resolve_run_target "$REPO_ROOT" "$1"
TIMEOUT_S="${2:-150}"

READY_FILE="$RESOLVED_RUN_DIR/ready"
FAILED_FILE="$RESOLVED_RUN_DIR/launch.failed"

print_failure_logs() {
  local f
  for f in "$RESOLVED_RUN_DIR"/logs/*.log; do
    [[ -f "$f" ]] || continue
    echo "--- tail $(basename "$f") ---" >&2
    tail -n 20 "$f" >&2 || true
  done
}

deadline=$(( $(date +%s) + TIMEOUT_S ))
until [[ -f "$READY_FILE" ]]; do
  if [[ -f "$FAILED_FILE" ]]; then
    echo "ERROR: Launch failed for run $RESOLVED_RUN_ID ($(cat "$FAILED_FILE"))." >&2
    print_failure_logs
    exit 1
  fi
  if [[ -f "$RESOLVED_INSTANCE_ENV" ]]; then
    # shellcheck disable=SC1090
    source "$RESOLVED_INSTANCE_ENV"
    if [[ -n "${LAUNCHER_PID:-}" ]] && ! kill -0 "$LAUNCHER_PID" 2>/dev/null && [[ ! -f "$READY_FILE" ]]; then
      echo "ERROR: Launcher PID $LAUNCHER_PID exited before run $RESOLVED_RUN_ID became ready." >&2
      print_failure_logs
      exit 1
    fi
  fi
  if [[ "$(date +%s)" -ge "$deadline" ]]; then
    echo "ERROR: Timed out after ${TIMEOUT_S}s waiting for $READY_FILE" >&2
    print_failure_logs
    exit 1
  fi
  sleep 0.2
done

"$SCRIPT_DIR/doctor.sh" "$RESOLVED_RUN_ID"
