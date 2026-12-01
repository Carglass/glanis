#!/usr/bin/env bash
set -euo pipefail

# Launch an isolated Glanis verification stack (Core API + Clinician Web + Patient Web)
# with checkout-derived free ports and a disposable PGlite database.
#
# By default, stays in the foreground supervising the child servers until stopped
# (intended to be started with your agent harness's background command runner, e.g.
# Bash run_in_background / IsDaemon: true). Pass --detach only in an interactive shell.
#
# Usage:
#   .agents/skills/verify-glanis/scripts/launch.sh [--no-patient] [--detach] <run-id>

START_PATIENT=1
DETACH=0
RUN_ID=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-patient)
      START_PATIENT=0
      shift
      ;;
    --detach)
      DETACH=1
      shift
      ;;
    -h|--help)
      sed -n '3,13p' "$0"
      exit 0
      ;;
    *)
      if [[ -z "$RUN_ID" ]]; then
        RUN_ID="$1"
        shift
      else
        echo "Unexpected argument: $1" >&2
        exit 2
      fi
      ;;
  esac
done

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

if command -v mise >/dev/null 2>&1; then
  eval "$(mise env -s bash)"
fi

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node is not on PATH (install mise and run 'mise install')." >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [[ "$NODE_MAJOR" -lt 26 ]]; then
  echo "ERROR: Node >= 26 is required (found $(node -v)). Run with 'mise exec -- ...'." >&2
  exit 1
fi

if [[ ! -d "$REPO_ROOT/node_modules" || ! -x "$REPO_ROOT/apps/clinician-web/node_modules/.bin/vite" ]]; then
  echo "ERROR: Dependencies are not installed. Run 'mise exec -- pnpm install' first." >&2
  exit 1
fi

if [[ -z "$RUN_ID" ]]; then
  RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
fi

RUN_DIR="$REPO_ROOT/.verify-artifacts/$RUN_ID"
DATA_DIR="$RUN_DIR/data"
LOG_DIR="$RUN_DIR/logs"
INSTANCE_ENV="$RUN_DIR/instance.env"

if [[ -e "$INSTANCE_ENV" ]]; then
  echo "ERROR: Run '$RUN_ID' already exists at $INSTANCE_ENV. Pick a new run-id." >&2
  exit 1
fi

mkdir -p "$DATA_DIR" "$LOG_DIR"

# Pick 3 distinct free localhost ports starting from a deterministic checkout-hashed base
# so parallel git worktrees never collide.
read -r CORE_PORT CLINICIAN_PORT PATIENT_PORT < <(
  node - "$REPO_ROOT" <<'EOF'
const crypto = require("node:crypto");
const net = require("node:net");

const repoRoot = process.argv[2];
const hash = crypto.createHash("sha256").update(repoRoot).digest();
const basePort = 14000 + (hash.readUInt16BE(0) % 2500) * 10;

function isFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

(async () => {
  const found = [];
  for (let p = basePort; p < 60000 && found.length < 3; p++) {
    if (await isFree(p)) found.push(p);
  }
  if (found.length < 3) {
    console.error("Could not find 3 free TCP ports");
    process.exit(1);
  }
  console.log(found.join(" "));
})();
EOF
)

if [[ "$START_PATIENT" -eq 0 ]]; then
  PATIENT_PORT=""
fi

CORE_PID=""
CLINICIAN_PID=""
PATIENT_PID=""

stop_children() {
  for pid in "$PATIENT_PID" "$CLINICIAN_PID" "$CORE_PID"; do
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done
}

cleanup_on_failure() {
  local code=$?
  if [[ "$code" -ne 0 ]]; then
    echo "Startup failed (exit $code); stopping processes started in this attempt..." >&2
    stop_children
    rm -rf "$DATA_DIR"
  fi
}
trap cleanup_on_failure EXIT

wait_until() {
  local name="$1"
  local pid="$2"
  local log_file="$3"
  local timeout_s="$4"
  shift 4
  local deadline=$(( $(date +%s) + timeout_s ))
  until "$@"; do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "ERROR: $name (PID $pid) exited before becoming ready. Tail of $log_file:" >&2
      tail -n 40 "$log_file" >&2 || true
      return 1
    fi
    if [[ "$(date +%s)" -ge "$deadline" ]]; then
      echo "ERROR: Timed out waiting for $name after ${timeout_s}s. Tail of $log_file:" >&2
      tail -n 40 "$log_file" >&2 || true
      return 1
    fi
    sleep 0.2
  done
}

# 1. Start Provider Node API (services/core) with isolated PGlite DB and seeded dev clinicians
(
  cd "$REPO_ROOT/services/core"
  exec env GLANIS_DEV=1 PORT="$CORE_PORT" DATABASE_URL="pglite://$DATA_DIR/node" \
    node --import tsx src/main.ts
) </dev/null >"$LOG_DIR/core.log" 2>&1 &
CORE_PID=$!

core_ready() {
  curl -fsS --max-time 1 "http://127.0.0.1:$CORE_PORT/v1/health" 2>/dev/null | grep -q '"ok":true' \
    && curl -fsS --max-time 1 "http://127.0.0.1:$CORE_PORT/v1/dev/clinicians" 2>/dev/null | grep -q '"dev-okafor"'
}
wait_until "core API" "$CORE_PID" "$LOG_DIR/core.log" 30 core_ready

# 2. Start Clinician Workspace (apps/clinician-web) proxied to this core instance
(
  cd "$REPO_ROOT/apps/clinician-web"
  exec env GLANIS_NODE_URL="http://127.0.0.1:$CORE_PORT" \
    ./node_modules/.bin/vite --host 127.0.0.1 --port "$CLINICIAN_PORT" --strictPort
) </dev/null >"$LOG_DIR/clinician.log" 2>&1 &
CLINICIAN_PID=$!

clinician_ready() {
  curl -fsS --max-time 1 "http://127.0.0.1:$CLINICIAN_PORT/" 2>/dev/null | grep -q "Glanis" \
    && curl -fsS --max-time 1 "http://127.0.0.1:$CLINICIAN_PORT/v1/health" 2>/dev/null | grep -q '"ok":true'
}
wait_until "clinician-web" "$CLINICIAN_PID" "$LOG_DIR/clinician.log" 30 clinician_ready

# 3. Start Patient App web build (apps/patient-mobile) pointed at this core instance
if [[ "$START_PATIENT" -eq 1 ]]; then
  (
    cd "$REPO_ROOT/apps/patient-mobile"
    exec env BROWSER=none EXPO_NO_TELEMETRY=1 EXPO_PUBLIC_GLANIS_NODE_URL="http://localhost:$CORE_PORT" \
      ./node_modules/.bin/expo start --web --localhost --port "$PATIENT_PORT"
  ) </dev/null >"$LOG_DIR/patient.log" 2>&1 &
  PATIENT_PID=$!

  patient_ready() {
    curl -fsS --max-time 1 "http://127.0.0.1:$PATIENT_PORT/" 2>/dev/null | grep -q "<title>Glanis</title>"
  }
  wait_until "patient-mobile (web)" "$PATIENT_PID" "$LOG_DIR/patient.log" 60 patient_ready
fi

GIT_REV="$(git rev-parse HEAD)"
STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
LAUNCHER_PID=""
if [[ "$DETACH" -eq 0 ]]; then
  LAUNCHER_PID="$$"
fi

# Atomic write so wait-ready.sh only sees instance.env once all services are ready.
cat >"${INSTANCE_ENV}.tmp" <<EOF
RUN_ID=$RUN_ID
REPO_ROOT=$REPO_ROOT
GIT_REV=$GIT_REV
STARTED_AT=$STARTED_AT
DATA_DIR=$DATA_DIR
LOG_DIR=$LOG_DIR
LAUNCHER_PID=$LAUNCHER_PID
CORE_PORT=$CORE_PORT
CORE_PID=$CORE_PID
CLINICIAN_PORT=$CLINICIAN_PORT
CLINICIAN_PID=$CLINICIAN_PID
PATIENT_PORT=$PATIENT_PORT
PATIENT_PID=$PATIENT_PID
EOF
mv "${INSTANCE_ENV}.tmp" "$INSTANCE_ENV"

trap - EXIT

echo "READY Glanis verification stack:"
echo "  RUN_ID=$RUN_ID"
echo "  INSTANCE_ENV=$INSTANCE_ENV"
echo "  CORE_URL=http://localhost:$CORE_PORT (PID $CORE_PID)"
echo "  CLINICIAN_URL=http://localhost:$CLINICIAN_PORT (PID $CLINICIAN_PID)"
if [[ -n "$PATIENT_PID" ]]; then
  echo "  PATIENT_URL=http://localhost:$PATIENT_PORT (PID $PATIENT_PID)"
fi

if [[ "$DETACH" -eq 1 ]]; then
  disown "$CORE_PID" "$CLINICIAN_PID" ${PATIENT_PID:+"$PATIENT_PID"} 2>/dev/null || true
  exit 0
fi

# Supervise children in foreground so background-command harnesses keep the process group alive.
trap 'stop_children; wait 2>/dev/null || true; exit 0' TERM INT
wait
