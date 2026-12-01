#!/usr/bin/env bash
# Shared helpers for verify-glanis scripts (sourced, not executed directly).

canonical_repo_root() {
  local top
  top="$(git rev-parse --show-toplevel)"
  (cd "$top" && pwd -P)
}

validate_run_id() {
  local repo_root="$1"
  local run_id="$2"

  if [[ -z "$run_id" ]]; then
    echo "ERROR: run-id must not be empty." >&2
    return 1
  fi
  if [[ "$run_id" == .* || "$run_id" == *".."* || ! "$run_id" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "ERROR: Invalid run-id '$run_id' (must match ^[A-Za-z0-9._-]+$, must not start with '.' or contain '..')." >&2
    return 1
  fi

  local feature_dir="$repo_root/.agents/skills/verify-glanis/features"
  if [[ -d "$feature_dir" ]]; then
    local f base
    for f in "$feature_dir"/*.md; do
      [[ -e "$f" ]] || continue
      base="$(basename "$f" .md)"
      if [[ "$run_id" == "$base" ]]; then
        echo "ERROR: run-id '$run_id' collides with feature name '$base'. Pick a distinct run-id." >&2
        return 1
      fi
    done
  fi
}

# Resolve a run-id or instance.env path strictly within $repo_root/.verify-artifacts/<valid-run-id>.
# Rejects symlinks on .verify-artifacts, <run-id>, and instance.env.
# Sets RESOLVED_RUN_ID, RESOLVED_RUN_DIR, RESOLVED_INSTANCE_ENV.
resolve_run_target() {
  local repo_root="$1"
  local arg="$2"
  local artifacts_root="$repo_root/.verify-artifacts"

  if [[ -L "$artifacts_root" ]]; then
    echo "ERROR: Refusing to use symlinked artifacts directory: $artifacts_root" >&2
    return 1
  fi

  local run_id run_dir env_file
  if [[ "$arg" == *"/"* || "$arg" == *".env" ]]; then
    if [[ -L "$arg" || ! -f "$arg" ]]; then
      echo "ERROR: instance.env not found or is a symlink: $arg" >&2
      return 1
    fi
    if [[ "$(basename "$arg")" != "instance.env" ]]; then
      echo "ERROR: Path argument must point to an instance.env file inside $artifacts_root/<run-id>/" >&2
      return 1
    fi
    local raw_parent parent_dir
    raw_parent="$(dirname "$arg")"
    if [[ -L "$raw_parent" ]]; then
      echo "ERROR: Refusing to use symlinked run directory: $raw_parent" >&2
      return 1
    fi
    parent_dir="$(cd "$raw_parent" && pwd -P)"
    run_id="$(basename "$parent_dir")"
    validate_run_id "$repo_root" "$run_id" || return 1
    if [[ "$parent_dir" != "$artifacts_root/$run_id" ]]; then
      echo "ERROR: Refusing to load instance.env outside this checkout's .verify-artifacts/: $arg" >&2
      return 1
    fi
    run_dir="$artifacts_root/$run_id"
    env_file="$run_dir/instance.env"
  else
    validate_run_id "$repo_root" "$arg" || return 1
    run_id="$arg"
    run_dir="$artifacts_root/$run_id"
    env_file="$run_dir/instance.env"
  fi

  if [[ -L "$run_dir" ]]; then
    echo "ERROR: Refusing to use symlinked run directory: $run_dir" >&2
    return 1
  fi
  if [[ -L "$env_file" ]]; then
    echo "ERROR: Refusing to load symlinked instance.env: $env_file" >&2
    return 1
  fi
  if [[ -d "$run_dir" ]]; then
    local canonical_run_dir
    canonical_run_dir="$(cd "$run_dir" && pwd -P)"
    if [[ "$canonical_run_dir" != "$run_dir" ]]; then
      echo "ERROR: Run directory resolved outside checkout artifacts root: $run_dir -> $canonical_run_dir" >&2
      return 1
    fi
  fi

  RESOLVED_RUN_ID="$run_id"
  RESOLVED_RUN_DIR="$run_dir"
  RESOLVED_INSTANCE_ENV="$env_file"
}

sha256_stdin() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 | awk '{print $1}'
  else
    node -e '
      const crypto = require("node:crypto");
      const chunks = [];
      process.stdin.on("data", (c) => chunks.push(c));
      process.stdin.on("end", () => console.log(crypto.createHash("sha256").update(Buffer.concat(chunks)).digest("hex")));
    '
  fi
}

# Digest of uncommitted tracked + untracked source file contents in app/package/service trees.
compute_worktree_digest() {
  local repo_root="$1"
  {
    git -C "$repo_root" diff HEAD -- apps packages services package.json pnpm-lock.yaml 2>/dev/null || true
    printf '\n---UNTRACKED---\n'
    local rel
    while IFS= read -r rel; do
      [[ -n "$rel" ]] || continue
      printf 'FILE:%s\n' "$rel"
      if [[ -L "$repo_root/$rel" ]]; then
        printf 'SYMLINK:'
        readlink "$repo_root/$rel" 2>/dev/null || true
        printf '\n'
      elif [[ -f "$repo_root/$rel" ]]; then
        wc -c <"$repo_root/$rel" 2>/dev/null || true
        cat "$repo_root/$rel" 2>/dev/null || true
        printf '\n'
      fi
    done < <(git -C "$repo_root" -c core.quotePath=false ls-files --others --exclude-standard -- apps packages services 2>/dev/null | LC_ALL=C sort)
  } | sha256_stdin
}

# Stable process incarnation token (start time) to detect PID reuse across runs.
get_pid_start_token() {
  local pid="$1"
  if [[ -r "/proc/$pid/stat" ]]; then
    local stat_line after_comm
    stat_line="$(cat "/proc/$pid/stat" 2>/dev/null || true)"
    if [[ "$stat_line" == *") "* ]]; then
      after_comm="${stat_line##*) }"
      awk '{print "linux:" $20}' <<<"$after_comm"
      return 0
    fi
  fi
  if command -v ps >/dev/null 2>&1; then
    local lstart
    lstart="$(LC_ALL=C ps -o lstart= -p "$pid" 2>/dev/null | tr -s ' ' | sed 's/^ //; s/ $//' || true)"
    if [[ -n "$lstart" ]]; then
      printf 'ps:%s\n' "$lstart"
      return 0
    fi
  fi
  echo ""
}

get_pid_cwd() {
  local pid="$1"
  if [[ -L "/proc/$pid/cwd" ]]; then
    readlink -f "/proc/$pid/cwd" 2>/dev/null || true
  elif command -v lsof >/dev/null 2>&1; then
    local out
    out="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null || true)"
    printf '%s\n' "$out" | sed -n 's/^n//p' | head -n 1
  else
    echo ""
  fi
}

pid_in_checkout() {
  local pid="$1"
  local repo_root="$2"
  local cwd
  cwd="$(get_pid_cwd "$pid")"
  [[ -n "$cwd" && ( "$cwd" == "$repo_root" || "$cwd" == "$repo_root/"* ) ]]
}

port_owned_by_pid() {
  local port="$1"
  local pid="$2"
  if command -v ss >/dev/null 2>&1; then
    local listeners
    listeners="$(ss -tlnp 2>/dev/null || true)"
    awk -v port=":$port" -v pid="pid=$pid," '
      {
        if (index($4, port) > 0 && substr($4, length($4) - length(port) + 1) == port && index($0, pid) > 0) {
          found = 1
        }
      }
      END { exit found ? 0 : 1 }
    ' <<<"$listeners"
  elif command -v lsof >/dev/null 2>&1; then
    local out
    out="$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -Fp 2>/dev/null || true)"
    grep -qx "p${pid}" <<<"$out"
  else
    return 2
  fi
}

# Check whether a PID is still alive AND matches expected_start.
# Returns:
#   0: alive and verified to match expected_start
#   1: no longer running, or running with a different start token (PID reused)
#   2: alive, but expected_start is empty or start token could not be read
_pid_still_matches() {
  local pid="$1"
  local expected_start="${2:-}"
  kill -0 "$pid" 2>/dev/null || return 1
  if [[ -z "$expected_start" ]]; then
    return 2
  fi
  local current_start
  current_start="$(get_pid_start_token "$pid")"
  if [[ -z "$current_start" ]]; then
    kill -0 "$pid" 2>/dev/null || return 1
    return 2
  fi
  [[ "$current_start" == "$expected_start" ]] || return 1
  return 0
}

# Stop a PID while verifying its non-empty start-time token before both SIGTERM and SIGKILL
# so PID reuse during the grace period (or a missing token) can never hit an unrelated process.
# Returns:
#   0: stopped gracefully (or already dead / PID reused)
#   2: force-killed with SIGKILL and confirmed dead
#   1: still alive after SIGKILL, or missing/unreadable start token while alive
stop_pid_gracefully() {
  local pid="$1"
  local expected_start="${2:-}"
  if [[ -z "$pid" ]] || ! kill -0 "$pid" 2>/dev/null; then
    return 0
  fi

  local match_rc=0
  _pid_still_matches "$pid" "$expected_start" || match_rc=$?
  if [[ "$match_rc" -eq 1 ]]; then
    return 0
  elif [[ "$match_rc" -eq 2 ]]; then
    return 1
  fi

  kill -TERM "$pid" 2>/dev/null || true
  local i=0
  while [[ "$i" -lt 25 ]]; do
    match_rc=0
    _pid_still_matches "$pid" "$expected_start" || match_rc=$?
    if [[ "$match_rc" -eq 1 ]]; then
      return 0
    elif [[ "$match_rc" -eq 2 ]]; then
      return 1
    fi
    sleep 0.2
    i=$((i + 1))
  done

  match_rc=0
  _pid_still_matches "$pid" "$expected_start" || match_rc=$?
  if [[ "$match_rc" -eq 1 ]]; then
    return 0
  elif [[ "$match_rc" -eq 2 ]]; then
    return 1
  fi

  kill -KILL "$pid" 2>/dev/null || true
  local j=0
  while [[ "$j" -lt 15 ]]; do
    match_rc=0
    _pid_still_matches "$pid" "$expected_start" || match_rc=$?
    if [[ "$match_rc" -eq 1 ]]; then
      return 2
    elif [[ "$match_rc" -eq 2 ]]; then
      return 1
    fi
    sleep 0.1
    j=$((j + 1))
  done

  match_rc=0
  _pid_still_matches "$pid" "$expected_start" || match_rc=$?
  if [[ "$match_rc" -eq 1 ]]; then
    return 2
  fi
  return 1
}
