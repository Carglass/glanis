#!/usr/bin/env bash
set -euo pipefail

# Wait until a backgrounded launch.sh run writes instance.env and passes doctor.sh.
#
# Usage:
#   .agents/skills/verify-glanis/scripts/wait-ready.sh <run-id> [timeout-seconds]

if [[ $# -lt 1 || $# -gt 2 || "$1" == "-h" || "$1" == "--help" ]]; then
  sed -n '3,7p' "$0" >&2
  exit 2
fi

RUN_ID="$1"
TIMEOUT_S="${2:-60}"
REPO_ROOT="$(git rev-parse --show-toplevel)"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTANCE_ENV="$REPO_ROOT/.verify-artifacts/$RUN_ID/instance.env"

deadline=$(( $(date +%s) + TIMEOUT_S ))
until [[ -f "$INSTANCE_ENV" ]]; do
  if [[ "$(date +%s)" -ge "$deadline" ]]; then
    echo "ERROR: Timed out after ${TIMEOUT_S}s waiting for $INSTANCE_ENV" >&2
    exit 1
  fi
  sleep 0.2
done

"$SCRIPT_DIR/doctor.sh" "$INSTANCE_ENV"
