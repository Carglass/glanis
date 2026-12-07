#!/usr/bin/env bash
# Restores a scripts/db/backup.sh archive into a fresh, empty database:
# `scripts/db/restore.sh <dump-file> <database-url>`.
#
# Before restoring, provision the cluster's roles as in docs/deployment.md §3 (glanis_lookup,
# glanis_owner, glanis_app): roles are cluster-wide and not part of a database backup. Create the
# target database owned by glanis_owner, then run this as a superuser (or the database owner with
# membership in glanis_lookup) so object owners, grants, row-level security and the SECURITY DEFINER
# lookup functions are restored exactly. The restore is one transaction: it applies whole or not at all.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/_pg.sh"

[[ $# -eq 2 ]] || die "usage: $0 <dump-file> <database-url>"
dump="$1"
url="$2"
[[ -f "$dump" ]] || die "$dump not found"

existing="$(pg_tool psql --no-password --dbname="$url" --tuples-only --no-align \
  --command="SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r','p') AND n.nspname NOT IN ('pg_catalog','information_schema')")"
[[ "$existing" == "0" ]] || die "the target database is not empty ($existing tables); restore into a fresh database"

pg_tool pg_restore --no-password --exit-on-error --single-transaction --dbname="$url" <"$dump"

migrations="$(pg_tool psql --no-password --dbname="$url" --tuples-only --no-align \
  --command="SELECT count(*) FROM schema_migrations")"
echo "restore: restored $dump ($migrations migrations recorded)"
