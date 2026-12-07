#!/usr/bin/env bash
# Logical backup of a Glanis node database: `scripts/db/backup.sh <database-url> <dump-file>`.
#
# Writes a pg_dump custom-format archive (compressed, restorable with scripts/db/restore.sh), then
# checks the archive's schema for key material: organization signing keys are never in a database
# backup (ADR-0010 §1). Connect as a backup role with BYPASSRLS (docs/deployment.md §5): every
# tenant table forces row-level security, so any other role would dump no rows, and pg_dump refuses.
#
# Sign-in state is left out (schema only): clinician web sessions and pending OIDC logins. A restore
# must never bring a revoked or expired browser session back to life; clinicians sign in again.
#
# Physical base backups with WAL archiving (pg_basebackup, pgBackRest) give point-in-time recovery
# and are documented alongside; this script is the portable, restore-tested logical backup.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/_pg.sh"

[[ $# -eq 2 ]] || die "usage: $0 <database-url> <dump-file>"
url="$1"
out="$2"
[[ ! -e "$out" ]] || die "$out already exists; refusing to overwrite a backup"

# The archive holds every organization's PHI: readable by the backup operator only.
umask 077
# A private partial file next to the target (same file system), so the final link is atomic.
tmp="$(mktemp "$(dirname -- "$out")/.$(basename -- "$out").XXXXXX.partial")"
trap 'rm -f "$tmp"' EXIT
# --no-password: never prompt; supply the password in the URL, PGPASSFILE or a service file.
pg_tool pg_dump --format=custom --compress=9 --no-password \
  --exclude-table-data=clinician_sessions --exclude-table-data=oidc_login_states \
  --dbname="$url" >"$tmp"

schema="$(pg_tool pg_restore --schema-only --file=- <"$tmp")"
if grep -Eiq "$KEY_MATERIAL_PATTERN" <<<"$schema"; then
  grep -Ein "$KEY_MATERIAL_PATTERN" <<<"$schema" >&2
  die "the database schema has a key-material column; this backup must not be kept"
fi
grep -q 'CREATE TABLE public.schema_migrations\|CREATE TABLE [a-z_0-9]*\.schema_migrations' <<<"$schema" ||
  die "the archive holds no Glanis schema (schema_migrations missing)"

# `ln` never replaces an existing file: a backup written meanwhile under the same name is kept.
ln -- "$tmp" "$out" || die "$out appeared while backing up; refusing to overwrite it"
rm -f -- "$tmp"
trap - EXIT
tables="$(pg_tool pg_restore --list <"$out" | grep -c "TABLE DATA" || true)"
echo "backup: wrote $out ($(wc -c <"$out") bytes, $tables tables with data); no key-material columns"
