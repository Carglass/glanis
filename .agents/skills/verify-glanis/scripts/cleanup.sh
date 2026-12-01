#!/usr/bin/env bash
set -euo pipefail

# Tear down only the processes and disposable PGlite data started by one verification run.
# Never kills by process name and never removes proof artifacts in .verify-artifacts/.
#
# Usage:
#   .agents/skills/verify-glanis/scripts/cleanup.sh <run-id|path/to/instance.env>

if [[ $# -ne 1 || "$1" == "-h" || "$1" == "--help" ]]; then
  sed -n '3,8p' "$0" >&2
  exit 2
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
ARG="$1"
if [[ -f "$ARG" ]]; then
  INSTANCE_ENV="$ARG"
else
  INSTANCE_ENV="$REPO_ROOT/.verify-artifacts/$ARG/instance.env"
fi

if [[ ! -f "$INSTANCE_ENV" ]]; then
  echo "No instance.env found at $INSTANCE_ENV; nothing to clean up." >&2
  exit 0
fi

# shellcheck disable=SC1090
source "$INSTANCE_ENV"

stop_pid() {
  local name="$1"
  local pid="${2:-}"
  if [[ -z "$pid" ]]; then
    return
  fi
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "Already stopped: $name (PID $pid)"
    return
  fi
  kill -TERM "$pid" 2>/dev/null || true
  local i=0
  while kill -0 "$pid" 2>/dev/null && [[ "$i" -lt 25 ]]; do
    sleep 0.2
    i=$((i + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -KILL "$pid" 2>/dev/null || true
    echo "Force-killed: $name (PID $pid)"
  else
    echo "Stopped: $name (PID $pid)"
  fi
}

stop_pid "patient-mobile" "${PATIENT_PID:-}"
stop_pid "clinician-web" "${CLINICIAN_PID:-}"
stop_pid "core" "${CORE_PID:-}"
stop_pid "launcher" "${LAUNCHER_PID:-}"

# Remove only the scratch database directory; preserve proof artifacts, logs, and instance.env.
if [[ -n "${DATA_DIR:-}" && "$DATA_DIR" == "$REPO_ROOT/.verify-artifacts/"*"/data" && -d "$DATA_DIR" ]]; then
  rm -rf "$DATA_DIR"
  echo "Removed disposable data directory: $DATA_DIR"
fi

echo "Cleanup complete for run ${RUN_ID:-unknown}. Proof artifacts under .verify-artifacts/ were preserved."
echo "Remember to close any T3 preview tabs (t3_preview_close) or simulators/emulators (device_close) opened for this run."
