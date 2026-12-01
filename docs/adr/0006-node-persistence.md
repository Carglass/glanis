---
id: ADR-0006
title: Provider Node Persistence — PostgreSQL with Append-Only Tables
status: current
date: 2026-11-30
deciders: []
supersedes: null
superseded_by: null
tags: [persistence, data-model, audit, core]
---

# ADR-0006: Provider Node Persistence — PostgreSQL with Append-Only Tables

## Context

[ADR-0001](./0001-monorepo-layout.md) leaves open how the core persists the domain model. The ADRs so far add hard requirements:

- Signed-off record versions are **immutable** ([ADR-0002](./0002-patient-custody-and-sync.md) §2).
- The audit log is **append-only and hash-chained per organization** ([ADR-0002](./0002-patient-custody-and-sync.md) §5).
- Ingest of delivered records is **atomic** with their labels and restrictions ([ADR-0003](./0003-consent-discovery-and-grants.md) §6).
- A revocation counts only once **durably applied** ([ADR-0002](./0002-patient-custody-and-sync.md) §3).
- Opening received content is an access that decides between **seal and delete** later ([ADR-0003](./0003-consent-discovery-and-grants.md) §7), so the read and its audit event must not come apart.

Nodes range from a single practice to a hospital group, and are self-hosted.

## Decision

1. **PostgreSQL** (16 or later) is the node database. Every hosted organization's data lives in the same database, and every table that holds patient data is keyed by `organization_id` first. Repositories always filter by it.
2. **Plain SQL, no ORM.** Schema changes are numbered SQL migration files applied in order at start-up and recorded in `schema_migrations`. Repositories are small typed functions over a minimal `Queryable` interface, which keeps the SQL that enforces invariants in plain view.
3. **Append-only is enforced by the database**, not only by code: triggers reject `UPDATE` and `DELETE` on `record_versions`, `audit_events` and `feed_entries`. Mutable state (drafts, grant status, received-copy state) lives in separate tables.
4. **Every state change that has an audit event writes it in the same transaction**, together with any patient feed entry. Ingest, grant application, revocation, expiry, and opening received content are each one transaction. A revocation is acknowledged to the patient app only after its transaction commits.
5. **Per-organization sequence heads** (`audit_heads`, `feed_heads`) are locked with `SELECT … FOR UPDATE` while appending, so the audit chain and the patient feed stay gap-free under concurrency. Every transaction that writes for an organization locks that organization's audit head **first**, so all lock acquisition follows one order and cannot deadlock. As a result, writes within one organization are serialized. That is acceptable at Foundation scale, and finer-grained locking is a follow-up once load is known.
6. **Expiry runs in a scheduled sweeper** inside the core, with an injectable clock. It does not wait for the next read.
7. **Development and tests** use [PGlite](https://pglite.dev) (PostgreSQL compiled to WebAssembly), so `pnpm test` needs no database server. The same migrations and repositories run unchanged on both drivers. CI runs the persistence and end-to-end suites against a real PostgreSQL as well.
8. **Organization signing keys** are stored in the database in the Foundation phase. That is not acceptable for production: moving them to a KMS or HSM is part of the organization signing keys ADR that ADR-0002 already calls for.

## Alternatives Considered

- **SQLite:** attractive for single-practice nodes, but weaker concurrency and fewer tools for the hospital end. PGlite already gives the zero-setup experience for development.
- **An ORM (Prisma, Drizzle) or a query builder (Kysely):** typed queries, but they hide the SQL that enforces the invariants above, and add migration machinery of their own. Can be revisited when the schema settles.
- **Event sourcing with an event store:** a natural fit for an append-only record, but a second system to operate for every clinic, and current-state queries would need projections from day one.
- **A document database:** flexible for record content, but transactions across records, grants and audit, and database-enforced immutability, are much harder.

## Consequences

### Positive
- Immutability and the audit chain survive a buggy code path, because the database refuses the write.
- One transaction per consent-relevant change makes the ADR-0003 guarantees (atomic ingest, durable revocation, audited reads) testable.
- Tests run against real PostgreSQL semantics without a server.

### Trade-offs & Risks
- PGlite is single-connection. Concurrency bugs only show up against a real server, which is why CI runs both.
- Plain SQL needs discipline: every new query must filter by organization. Repository tests cover cross-organization isolation.
- Keys in the database are a known Foundation shortcut (point 8).

## Follow-ups

- Backup, restore and retention-period enforcement for sealed records.
- Partitioning of `audit_events` and `feed_entries` once volumes are known.
- Move organization keys to a KMS/HSM (organization signing keys ADR).
