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
# Sets RESOLVED_RUN_ID, RESOLVED_RUN_DIR, RESOLVED_INSTANCE_ENV.
resolve_run_target() {
  local repo_root="$1"
  local arg="$2"
  local artifacts_root="$repo_root/.verify-artifacts"

  if [[ "$arg" == *"/"* || "$arg" == *".env" ]]; then
    if [[ -L "$arg" || ! -f "$arg" ]]; then
      echo "ERROR: instance.env not found or is a symlink: $arg" >&2
      return 1
    fi
    if [[ "$(basename "$arg")" != "instance.env" ]]; then
      echo "ERROR: Path argument must point to an instance.env file inside $artifacts_root/<run-id>/" >&2
      return 1
    fi
    local parent_dir run_id
    parent_dir="$(cd "$(dirname "$arg")" && pwd -P)"
    run_id="$(basename "$parent_dir")"
    validate_run_id "$repo_root" "$run_id" || return 1
    if [[ "$parent_dir" != "$artifacts_root/$run_id" ]]; then
      echo "ERROR: Refusing to load instance.env outside this checkout's .verify-artifacts/: $arg" >&2
      return 1
    fi
    RESOLVED_RUN_ID="$run_id"
    RESOLVED_RUN_DIR="$parent_dir"
    RESOLVED_INSTANCE_ENV="$parent_dir/instance.env"
  else
    validate_run_id "$repo_root" "$arg" || return 1
    RESOLVED_RUN_ID="$arg"
    RESOLVED_RUN_DIR="$artifacts_root/$arg"
    RESOLVED_INSTANCE_ENV="$RESOLVED_RUN_DIR/instance.env"
  fi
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

# Digest of uncommitted tracked + untracked changes in app/package/service source trees.
compute_worktree_digest() {
  local repo_root="$1"
  {
    git -C "$repo_root" diff HEAD -- apps packages services package.json pnpm-lock.yaml 2>/dev/null || true
    printf '\n---UNTRACKED---\n'
    git -C "$repo_root" ls-files --others --exclude-standard -- apps packages services 2>/dev/null | sort || true
  } | sha256_stdin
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

stop_pid_gracefully() {
  local pid="$1"
  if [[ -z "$pid" ]] || ! kill -0 "$pid" 2>/dev/null; then
    return 0
  fi
  kill -TERM "$pid" 2>/dev/null || true
  local i=0
  while kill -0 "$pid" 2>/dev/null && [[ "$i" -lt 25 ]]; do
    sleep 0.2
    i=$((i + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -KILL "$pid" 2>/dev/null || true
    local j=0
    while kill -0 "$pid" 2>/dev/null && [[ "$j" -lt 10 ]]; do
      sleep 0.1
      j=$((j + 1))
    done
    return 2
  fi
  return 0
}
