#!/usr/bin/env bash
set -euo pipefail

# Tear down only the processes and disposable PGlite data started by one verification run.
# Verifies process identity (start-time token + checkout cwd) before signaling any PID,
# confirms shutdown before deleting data/ or writing the stopped marker, and never removes
# proof artifacts in .verify-artifacts/.
#
# Usage:
#   .agents/skills/verify-glanis/scripts/cleanup.sh <run-id|path/to/instance.env>

if [[ $# -ne 1 || "$1" == "-h" || "$1" == "--help" ]]; then
  sed -n '3,10p' "$0" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=_lib.sh
source "$SCRIPT_DIR/_lib.sh"

CURRENT_ROOT="$(canonical_repo_root)"
resolve_run_target "$CURRENT_ROOT" "$1"

STOPPED_FILE="$RESOLVED_RUN_DIR/stopped"
EXPECTED_DATA_DIR="$RESOLVED_RUN_DIR/data"
CLEANUP_INCOMPLETE=0

if [[ ! -d "$RESOLVED_RUN_DIR" ]]; then
  echo "No run directory found at $RESOLVED_RUN_DIR; nothing to stop."
  exit 0
fi

if [[ ! -f "$RESOLVED_INSTANCE_ENV" ]]; then
  echo "ERROR: Run directory exists at $RESOLVED_RUN_DIR without instance.env (launch may still be initializing); refusing to delete data." >&2
  exit 1
fi

# shellcheck disable=SC1090
source "$RESOLVED_INSTANCE_ENV"

if [[ -f "$STOPPED_FILE" ]]; then
  echo "Run $RESOLVED_RUN_ID was already cleaned up ($(cat "$STOPPED_FILE")); skipping PID signals to avoid PID reuse."
else
  stop_verified_pid() {
    local name="$1"
    local pid="${2:-}"
    local expected_start="${3:-}"
    if [[ -z "$pid" ]]; then
      return
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "Already stopped: $name (PID $pid)"
      return
    fi
    if [[ -z "$expected_start" ]]; then
      echo "ERROR: Missing recorded start-time token for live PID $pid ($name); refusing to signal or delete data." >&2
      CLEANUP_INCOMPLETE=1
      return
    fi
    local actual_start
    actual_start="$(get_pid_start_token "$pid")"
    if [[ -z "$actual_start" ]]; then
      if ! kill -0 "$pid" 2>/dev/null; then
        echo "Already stopped: $name (PID $pid)"
        return
      fi
      echo "ERROR: Could not read start-time token for live PID $pid ($name); refusing to signal or delete data." >&2
      CLEANUP_INCOMPLETE=1
      return
    fi
    if [[ "$actual_start" != "$expected_start" ]]; then
      echo "Already exited (PID $pid was reused by another process): skipping $name"
      return
    fi
    if ! pid_in_checkout "$pid" "$CURRENT_ROOT"; then
      if ! kill -0 "$pid" 2>/dev/null; then
        echo "Already stopped: $name (PID $pid)"
        return
      fi
      echo "ERROR: $name (PID $pid) cwd is not inside this checkout ($CURRENT_ROOT); refusing to signal." >&2
      CLEANUP_INCOMPLETE=1
      return
    fi
    local rc=0
    stop_pid_gracefully "$pid" "$expected_start" || rc=$?
    if [[ "$rc" -eq 0 ]]; then
      echo "Stopped: $name (PID $pid)"
    elif [[ "$rc" -eq 2 ]]; then
      echo "Force-killed: $name (PID $pid)"
    else
      echo "ERROR: $name (PID $pid) is still running after SIGKILL." >&2
      CLEANUP_INCOMPLETE=1
    fi
  }

  # Stop launcher first so a mid-startup run stops spawning new services before verifying children.
  stop_verified_pid "launcher" "${LAUNCHER_PID:-}" "${LAUNCHER_START:-}"
  # Re-read instance.env after launcher exits in case it recorded another child before stopping.
  if [[ -f "$RESOLVED_INSTANCE_ENV" && ! -L "$RESOLVED_INSTANCE_ENV" ]]; then
    # shellcheck disable=SC1090
    source "$RESOLVED_INSTANCE_ENV"
  fi
  stop_verified_pid "patient-mobile" "${PATIENT_PID:-}" "${PATIENT_START:-}"
  stop_verified_pid "clinician-web" "${CLINICIAN_PID:-}" "${CLINICIAN_START:-}"
  stop_verified_pid "core" "${CORE_PID:-}" "${CORE_START:-}"

  if [[ "$CLEANUP_INCOMPLETE" -ne 0 ]]; then
    echo "ERROR: Cleanup incomplete for run $RESOLVED_RUN_ID; leaving data directory intact and not writing stopped marker." >&2
    exit 1
  fi

  printf 'stopped=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$STOPPED_FILE"
fi

# Derive deletion target strictly from the validated non-symlink run directory; never follow symlinks.
if [[ ! -L "$RESOLVED_RUN_DIR" && -d "$EXPECTED_DATA_DIR" && ! -L "$EXPECTED_DATA_DIR" ]]; then
  rm -rf "$EXPECTED_DATA_DIR"
  echo "Removed disposable data directory: $EXPECTED_DATA_DIR"
fi

echo "Cleanup complete for run $RESOLVED_RUN_ID. Proof artifacts under .verify-artifacts/ were preserved."
echo "Remember to close any T3 preview tabs (t3_preview_close) or simulators/emulators (device_close) opened for this run."
