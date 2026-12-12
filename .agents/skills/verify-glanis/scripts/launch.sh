#!/usr/bin/env bash
set -euo pipefail

# Launch an isolated Glanis verification stack (Core API + Clinician Web + Patient Web)
# with checkout-derived free ports and a disposable PGlite database.
#
# By default, stays in the foreground supervising the child servers until stopped
# (intended for agent background runners: Claude run_in_background, Antigravity IsDaemon,
# or persistent shells). Pass --detach only when starting with nohup/setsid or interactively.
#
# Usage:
#   .agents/skills/verify-glanis/scripts/launch.sh [--no-patient] [--detach] <run-id>

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=_lib.sh
source "$SCRIPT_DIR/_lib.sh"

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

REPO_ROOT="$(canonical_repo_root)"
cd "$REPO_ROOT"

# Activate mise Node 26 toolchain (check common non-interactive install locations too).
MISE_BIN=""
if command -v mise >/dev/null 2>&1; then
  MISE_BIN="$(command -v mise)"
elif [[ -x "$HOME/.local/bin/mise" ]]; then
  MISE_BIN="$HOME/.local/bin/mise"
elif [[ -x "/opt/homebrew/bin/mise" ]]; then
  MISE_BIN="/opt/homebrew/bin/mise"
fi

if [[ -n "$MISE_BIN" ]]; then
  MISE_ERR_FILE="$(mktemp)"
  if ! MISE_ENV_OUT="$("$MISE_BIN" env -s bash 2>"$MISE_ERR_FILE")"; then
    echo "ERROR: 'mise env -s bash' failed. If this worktree is untrusted, run 'mise trust' first." >&2
    cat "$MISE_ERR_FILE" >&2 || true
    rm -f "$MISE_ERR_FILE"
    exit 1
  fi
  rm -f "$MISE_ERR_FILE"
  eval "$MISE_ENV_OUT"
fi

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node is not on PATH (install mise and run 'mise install')." >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [[ "$NODE_MAJOR" -lt 26 ]]; then
  echo "ERROR: Node >= 26 is required (found $(node -v)). Run with 'mise exec -- ...' or trust mise.toml." >&2
  exit 1
fi

if [[ ! -d "$REPO_ROOT/node_modules" || ! -x "$REPO_ROOT/apps/clinician-web/node_modules/.bin/vite" ]]; then
  echo "ERROR: Dependencies are not installed. Run 'mise exec -- pnpm install' first." >&2
  exit 1
fi
if [[ "$START_PATIENT" -eq 1 && ! -x "$REPO_ROOT/apps/patient-mobile/node_modules/.bin/expo" ]]; then
  echo "ERROR: Patient App dependencies are missing (expo binary not found). Run 'mise exec -- pnpm install' first." >&2
  exit 1
fi

if [[ -z "$RUN_ID" ]]; then
  RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
fi
validate_run_id "$REPO_ROOT" "$RUN_ID"

ARTIFACTS_ROOT="$REPO_ROOT/.verify-artifacts"
RUN_DIR="$ARTIFACTS_ROOT/$RUN_ID"
DATA_DIR="$RUN_DIR/data"
LOG_DIR="$RUN_DIR/logs"
INSTANCE_ENV="$RUN_DIR/instance.env"
READY_FILE="$RUN_DIR/ready"
FAILED_FILE="$RUN_DIR/launch.failed"
LOCK_DIR="$ARTIFACTS_ROOT/.launch.lock"

if [[ -L "$ARTIFACTS_ROOT" ]]; then
  echo "ERROR: Refusing to launch with symlinked artifacts directory: $ARTIFACTS_ROOT" >&2
  exit 1
fi
mkdir -p "$ARTIFACTS_ROOT"

# Claim the run directory atomically so two launches can never share one run-id.
if ! mkdir "$RUN_DIR" 2>/dev/null; then
  echo "ERROR: Run directory already exists at $RUN_DIR. Pick a new run-id." >&2
  exit 1
fi

# Record build identity BEFORE creating data/ or spawning servers.
GIT_REV="$(git -C "$REPO_ROOT" rev-parse HEAD)"
GIT_WORKTREE_DIGEST="$(compute_worktree_digest "$REPO_ROOT")"
STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
NODE_ID="verify-$RUN_ID"
LAUNCHER_PID="$$"
LAUNCHER_START="$(get_pid_start_token "$$")"

CORE_PORT=""
CLINICIAN_PORT=""
PATIENT_PORT=""
CORE_PID=""
CORE_START=""
CLINICIAN_PID=""
CLINICIAN_START=""
PATIENT_PID=""
PATIENT_START=""
PENDING_BG_PID=""
PENDING_BG_START=""
LOCK_HELD=0
READY=0

write_instance_env() {
  local tmp="${INSTANCE_ENV}.tmp.$$"
  {
    printf 'RUN_ID=%q\n' "$RUN_ID"
    printf 'REPO_ROOT=%q\n' "$REPO_ROOT"
    printf 'GIT_REV=%q\n' "$GIT_REV"
    printf 'GIT_WORKTREE_DIGEST=%q\n' "$GIT_WORKTREE_DIGEST"
    printf 'STARTED_AT=%q\n' "$STARTED_AT"
    printf 'NODE_ID=%q\n' "$NODE_ID"
    printf 'DATA_DIR=%q\n' "$DATA_DIR"
    printf 'LOG_DIR=%q\n' "$LOG_DIR"
    printf 'LAUNCHER_PID=%q\n' "$LAUNCHER_PID"
    printf 'LAUNCHER_START=%q\n' "$LAUNCHER_START"
    printf 'CORE_PORT=%q\n' "$CORE_PORT"
    printf 'CORE_PID=%q\n' "$CORE_PID"
    printf 'CORE_START=%q\n' "$CORE_START"
    printf 'CLINICIAN_PORT=%q\n' "$CLINICIAN_PORT"
    printf 'CLINICIAN_PID=%q\n' "$CLINICIAN_PID"
    printf 'CLINICIAN_START=%q\n' "$CLINICIAN_START"
    printf 'PATIENT_PORT=%q\n' "$PATIENT_PORT"
    printf 'PATIENT_PID=%q\n' "$PATIENT_PID"
    printf 'PATIENT_START=%q\n' "$PATIENT_START"
  } >"$tmp"
  mv "$tmp" "$INSTANCE_ENV"
}

release_lock() {
  if [[ "$LOCK_HELD" -eq 1 ]]; then
    rm -rf "$LOCK_DIR" 2>/dev/null || true
    LOCK_HELD=0
  fi
}

acquire_lock() {
  local deadline=$(( $(date +%s) + 120 ))
  while ! mkdir "$LOCK_DIR" 2>/dev/null; do
    if [[ -f "$LOCK_DIR/pid" ]]; then
      local owner
      owner="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
      if [[ -n "$owner" ]] && ! kill -0 "$owner" 2>/dev/null; then
        rm -rf "$LOCK_DIR" 2>/dev/null || true
        continue
      fi
    fi
    if [[ "$(date +%s)" -ge "$deadline" ]]; then
      echo "ERROR: Timed out waiting for checkout launch lock at $LOCK_DIR" >&2
      return 1
    fi
    sleep 0.2
  done
  printf '%s\n' "$$" >"$LOCK_DIR/pid"
  LOCK_HELD=1
}

stop_all_children() {
  local rc=0 stop_rc
  local -a pairs=(
    "${PENDING_BG_PID:-}|${PENDING_BG_START:-}"
    "${PATIENT_PID:-}|${PATIENT_START:-}"
    "${CLINICIAN_PID:-}|${CLINICIAN_START:-}"
    "${CORE_PID:-}|${CORE_START:-}"
  )
  local pair pid start_token
  for pair in "${pairs[@]}"; do
    pid="${pair%%|*}"
    start_token="${pair#*|}"
    [[ -n "$pid" ]] || continue
    stop_rc=0
    stop_pid_gracefully "$pid" "$start_token" || stop_rc=$?
    if [[ "$stop_rc" -eq 1 ]]; then
      rc=1
    fi
  done
  return "$rc"
}

on_startup_failure() {
  local code=$?
  release_lock
  if [[ "$READY" -eq 0 && "$code" -ne 0 ]]; then
    printf 'exit=%s\n' "$code" >"$FAILED_FILE" 2>/dev/null || true
    echo "Startup failed (exit $code); stopping processes started in this attempt..." >&2
    if stop_all_children; then
      if [[ -n "$DATA_DIR" && ! -L "$RUN_DIR" && ! -L "$DATA_DIR" && -d "$DATA_DIR" ]]; then
        rm -rf "$DATA_DIR"
      fi
    else
      echo "WARNING: One or more child processes failed to terminate; keeping $DATA_DIR intact." >&2
    fi
  fi
}

on_startup_signal() {
  # Capture $! in case the signal arrived right after spawning a background child
  # before Bash assigned its named *_PID / *_START variables.
  local last_bg="${!:-}"
  if [[ -n "$last_bg" ]]; then
    if [[ "$last_bg" == "$CORE_PID" && -z "$CORE_START" ]]; then
      CORE_START="$(get_pid_start_token "$last_bg")"
    elif [[ "$last_bg" == "$CLINICIAN_PID" && -z "$CLINICIAN_START" ]]; then
      CLINICIAN_START="$(get_pid_start_token "$last_bg")"
    elif [[ "$last_bg" == "$PATIENT_PID" && -z "$PATIENT_START" ]]; then
      PATIENT_START="$(get_pid_start_token "$last_bg")"
    elif [[ "$last_bg" != "$CORE_PID" && "$last_bg" != "$CLINICIAN_PID" && "$last_bg" != "$PATIENT_PID" ]]; then
      local bg_ppid
      bg_ppid="$(ps -o ppid= -p "$last_bg" 2>/dev/null | tr -d ' ' || true)"
      if [[ "$bg_ppid" == "$$" ]]; then
        PENDING_BG_PID="$last_bg"
        PENDING_BG_START="$(get_pid_start_token "$last_bg")"
      fi
    fi
  fi
  echo "Launch interrupted during startup; cleaning up..." >&2
  exit 143
}

trap on_startup_failure EXIT
trap on_startup_signal TERM INT

# Publish initial instance.env BEFORE creating data/ or logs/ so cleanup.sh always sees LAUNCHER_PID.
write_instance_env
mkdir -p "$DATA_DIR" "$LOG_DIR"

# Serialize port allocation + bind within this checkout so parallel runs never pick identical ports.
acquire_lock

PORTS_RAW="$(
  node - "$REPO_ROOT" <<'EOF'
const crypto = require("node:crypto");
const net = require("node:net");

const repoRoot = process.argv[2];
const hash = crypto.createHash("sha256").update(repoRoot).digest();
const basePort = 14000 + (hash.readUInt16BE(0) % 2500) * 10;

function canBind(port, host) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", (err) => {
      // Allow IPv6 probe to pass on IPv4-only hosts.
      if (host === "::" && (err.code === "EAFNOSUPPORT" || err.code === "EADDRNOTAVAIL")) {
        resolve(true);
        return;
      }
      resolve(false);
    });
    srv.listen({ port, host, ipv6Only: host === "::" ? true : undefined }, () => {
      srv.close(() => resolve(true));
    });
  });
}

async function isFree(port) {
  return (await canBind(port, "127.0.0.1")) && (await canBind(port, "::"));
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
)"
read -r CORE_PORT CLINICIAN_PORT PATIENT_PORT <<<"$PORTS_RAW"
if [[ -z "$CORE_PORT" || -z "$CLINICIAN_PORT" || -z "$PATIENT_PORT" ]]; then
  echo "ERROR: Port allocator returned empty ports." >&2
  exit 1
fi
if [[ "$START_PATIENT" -eq 0 ]]; then
  PATIENT_PORT=""
fi
write_instance_env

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

# 1. Start Provider Node API (services/core) with isolated PGlite DB, unique nodeId, and seeded dev clinicians
(
  cd "$REPO_ROOT/services/core"
  exec env GLANIS_DEV=1 PORT="$CORE_PORT" GLANIS_NODE_ID="$NODE_ID" DATABASE_URL="pglite://$DATA_DIR/node" \
    node --import tsx src/main.ts
) </dev/null >"$LOG_DIR/core.log" 2>&1 &
CORE_PID=$!
CORE_START="$(get_pid_start_token "$CORE_PID")"
write_instance_env

core_ready() {
  local health clinicians dir
  health="$(curl -fsS --max-time 1 "http://127.0.0.1:$CORE_PORT/v1/health" 2>/dev/null)" || return 1
  [[ "$health" == *'"ok":true'* ]] || return 1
  dir="$(curl -fsS --max-time 1 "http://127.0.0.1:$CORE_PORT/v1/directory" 2>/dev/null)" || return 1
  [[ "$dir" == *"\"nodeId\":\"$NODE_ID\""* ]] || return 1
  clinicians="$(curl -fsS --max-time 1 "http://127.0.0.1:$CORE_PORT/v1/dev/clinicians" 2>/dev/null)" || return 1
  local id
  for id in clin-okafor clin-brandt clin-desk clin-admin clin-moreau; do
    [[ "$clinicians" == *"\"$id\""* ]] || return 1
  done
}
wait_until "core API" "$CORE_PID" "$LOG_DIR/core.log" 30 core_ready

# 2. Start Clinician Workspace (apps/clinician-web) proxied to this exact core instance
(
  cd "$REPO_ROOT/apps/clinician-web"
  unset VITE_GLANIS_NODE_URL
  exec env GLANIS_NODE_URL="http://127.0.0.1:$CORE_PORT" \
    ./node_modules/.bin/vite --host 127.0.0.1 --port "$CLINICIAN_PORT" --strictPort
) </dev/null >"$LOG_DIR/clinician.log" 2>&1 &
CLINICIAN_PID=$!
CLINICIAN_START="$(get_pid_start_token "$CLINICIAN_PID")"
write_instance_env

clinician_ready() {
  local html dir
  html="$(curl -fsS --max-time 1 "http://127.0.0.1:$CLINICIAN_PORT/" 2>/dev/null)" || return 1
  [[ "$html" == *"Glanis"* ]] || return 1
  dir="$(curl -fsS --max-time 1 "http://127.0.0.1:$CLINICIAN_PORT/v1/directory" 2>/dev/null)" || return 1
  [[ "$dir" == *"\"nodeId\":\"$NODE_ID\""* ]]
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
  PATIENT_START="$(get_pid_start_token "$PATIENT_PID")"
  write_instance_env

  patient_ready() {
    local html
    html="$(curl -fsS --max-time 1 "http://127.0.0.1:$PATIENT_PORT/" 2>/dev/null)" || return 1
    [[ "$html" == *"<title>Glanis</title>"* ]]
  }
  wait_until "patient-mobile (web)" "$PATIENT_PID" "$LOG_DIR/patient.log" 60 patient_ready
fi

# Release port-allocation lock now that all servers are bound and listening.
release_lock

READY=1
printf 'ready=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"${READY_FILE}.tmp.$$"
mv "${READY_FILE}.tmp.$$" "$READY_FILE"
trap - EXIT

echo "READY Glanis verification stack:"
echo "  RUN_ID=$RUN_ID"
echo "  NODE_ID=$NODE_ID"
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
trap 'stop_all_children; wait 2>/dev/null || true; exit 0' TERM INT
wait
