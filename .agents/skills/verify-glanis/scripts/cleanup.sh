#!/usr/bin/env bash
set -euo pipefail

# Tear down only the processes and disposable PGlite data started by one verification run.
# Verifies checkout ownership before signaling any PID, records a stopped marker to prevent
# PID-reuse kills on repeated calls, and never removes proof artifacts in .verify-artifacts/.
#
# Usage:
#   .agents/skills/verify-glanis/scripts/cleanup.sh <run-id|path/to/instance.env>

if [[ $# -ne 1 || "$1" == "-h" || "$1" == "--help" ]]; then
  sed -n '3,9p' "$0" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=_lib.sh
source "$SCRIPT_DIR/_lib.sh"

CURRENT_ROOT="$(canonical_repo_root)"
resolve_run_target "$CURRENT_ROOT" "$1"

STOPPED_FILE="$RESOLVED_RUN_DIR/stopped"
EXPECTED_DATA_DIR="$RESOLVED_RUN_DIR/data"

if [[ ! -f "$RESOLVED_INSTANCE_ENV" ]]; then
  echo "No instance.env found at $RESOLVED_INSTANCE_ENV; nothing to stop." >&2
else
  # shellcheck disable=SC1090
  source "$RESOLVED_INSTANCE_ENV"

  if [[ -f "$STOPPED_FILE" ]]; then
    echo "Run $RESOLVED_RUN_ID was already cleaned up ($(cat "$STOPPED_FILE")); skipping PID signals to avoid PID reuse."
  else
    stop_verified_pid() {
      local name="$1"
      local pid="${2:-}"
      if [[ -z "$pid" ]]; then
        return
      fi
      if ! kill -0 "$pid" 2>/dev/null; then
        echo "Already stopped: $name (PID $pid)"
        return
      fi
      if ! pid_in_checkout "$pid" "$CURRENT_ROOT"; then
        echo "SKIPPED: $name (PID $pid) cwd is not inside this checkout ($CURRENT_ROOT); refusing to signal." >&2
        return
      fi
      local rc=0
      stop_pid_gracefully "$pid" || rc=$?
      if [[ "$rc" -eq 2 ]]; then
        echo "Force-killed: $name (PID $pid)"
      else
        echo "Stopped: $name (PID $pid)"
      fi
    }

    # Stop launcher first so a mid-startup run stops spawning new services before verifying children.
    stop_verified_pid "launcher" "${LAUNCHER_PID:-}"
    stop_verified_pid "patient-mobile" "${PATIENT_PID:-}"
    stop_verified_pid "clinician-web" "${CLINICIAN_PID:-}"
    stop_verified_pid "core" "${CORE_PID:-}"

    printf 'stopped=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$STOPPED_FILE"
  fi
fi

# Derive deletion target strictly from the validated run directory; never follow symlinks.
if [[ -d "$EXPECTED_DATA_DIR" && ! -L "$EXPECTED_DATA_DIR" ]]; then
  rm -rf "$EXPECTED_DATA_DIR"
  echo "Removed disposable data directory: $EXPECTED_DATA_DIR"
fi

echo "Cleanup complete for run $RESOLVED_RUN_ID. Proof artifacts under .verify-artifacts/ were preserved."
echo "Remember to close any T3 preview tabs (t3_preview_close) or simulators/emulators (device_close) opened for this run."
