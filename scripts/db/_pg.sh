#!/usr/bin/env bash
# Shared helpers for the PostgreSQL backup and restore scripts (docs/deployment.md §5).
#
# The PostgreSQL client tools must be at least as new as the server (PostgreSQL 19). Set
# GLANIS_PG_CLIENT_IMAGE (e.g. postgres:19) to run them from that image on the host network when
# the host has no matching pg_dump/pg_restore; CONTAINER_RUNTIME picks docker (default) or podman.
# The container sees the libpq environment variables that are set (PGPASSWORD, PGSSLMODE, ...),
# and host files named by PGPASSFILE, PGSERVICEFILE, PGSSLROOTCERT, PGSSLCERT, PGSSLKEY or PGSSLCRL
# are mounted read-only at /run/glanis-pg/<VAR>. Default ~/.pgpass and URL-embedded file paths are
# not mounted.
set -euo pipefail

pg_tool() {
  local tool="$1"
  shift
  if [[ -n "${GLANIS_PG_CLIENT_IMAGE:-}" ]]; then
    local forward=() name val
    while IFS= read -r name; do
      case "$name" in
        PGPASSFILE | PGSERVICEFILE | PGSSLROOTCERT | PGSSLCERT | PGSSLKEY | PGSSLCRL)
          val="${!name}"
          [[ -n "$val" ]] || continue
          if [[ "$name" == PGSSLROOTCERT && "$val" == system ]]; then
            forward+=(-e "$name")
            continue
          fi
          [[ -f "$val" ]] || die "$name points to a missing file: $val"
          val="$(cd -- "$(dirname -- "$val")" && printf '%s/%s' "$(pwd -P)" "$(basename -- "$val")")"
          forward+=(-v "$val:/run/glanis-pg/$name:ro" -e "$name=/run/glanis-pg/$name")
          ;;
        *)
          forward+=(-e "$name")
          ;;
      esac
    done < <(compgen -e | grep -E '^PG[A-Z_]+$' || true)
    "${CONTAINER_RUNTIME:-docker}" run --rm -i --network host "${forward[@]}" "$GLANIS_PG_CLIENT_IMAGE" "$tool" "$@"
  else
    "$tool" "$@"
  fi
}

# Column names that would mean key material sits in the database. Organization signing keys live in
# custody (sealed keyfile, TPM, KMS/HSM), never in PostgreSQL (ADR-0010 §1).
KEY_MATERIAL_PATTERN='(secret_key|private_key|signing_key|secret_seed|signing_seed|private_seed|key_seed)'

die() {
  echo "error: $*" >&2
  exit 1
}
