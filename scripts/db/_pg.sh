#!/usr/bin/env bash
# Shared helpers for the PostgreSQL backup and restore scripts (docs/deployment.md §5).
#
# The PostgreSQL client tools must be at least as new as the server (PostgreSQL 19). Set
# GLANIS_PG_CLIENT_IMAGE (e.g. postgres:19) to run them from that image on the host network when
# the host has no matching pg_dump/pg_restore; CONTAINER_RUNTIME picks docker (default) or podman.
set -euo pipefail

pg_tool() {
  local tool="$1"
  shift
  if [[ -n "${GLANIS_PG_CLIENT_IMAGE:-}" ]]; then
    "${CONTAINER_RUNTIME:-docker}" run --rm -i --network host "$GLANIS_PG_CLIENT_IMAGE" "$tool" "$@"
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
