---
id: ADR-0001
title: Monorepo Layout with a Shared Domain Package
status: current
date: 2026-11-28
deciders: []
supersedes: null
superseded_by: null
tags: [repository, tooling, architecture]
---

# ADR-0001: Monorepo Layout with a Shared Domain Package

## Context

The Foundation phase of [vision.md](../vision.md) needs three deliverables built together:

- a **clinician web front-end** (principle 3: modern clinical UX, providers are primary daily users),
- a **patient mobile app** (principle 4: patient holds a local longitudinal copy and controls consent),
- a **core backend** that runs inside a provider node (principle 6: Medical Data Core).

The first use cases — clinician captures data, clinician discovers and requests categories, patient views their data, patient authorizes access — cut across all three. The consent contract (what a grant is, what a category is, what a record looks like) must be identical in the backend that enforces it, the clinician app that requests it and the patient app that issues it. Drift between them would be a privacy bug, not a cosmetic one.

The team is small, and the domain model will change often while it is being discovered.

## Decision

Keep the whole project in a **single monorepo** with this layout:

```
apps/
  clinician-web/     # clinician front-end (web)
  patient-mobile/    # patient app (iOS/Android)
services/
  core/              # Medical Data Core backend, deployed per provider node
packages/
  domain/            # record model, category taxonomy, consent/grant model, provenance — no I/O
  api-contract/      # schema of the node API and node<->patient-app sync protocol
docs/
  vision.md
  adr/
```

Rules:

1. `packages/domain` is the **single source of truth** for the record, category, grant and provenance types and for pure functions such as "does grant G allow reading record R". Apps and services depend on it; it depends on nothing in the repo.
2. `packages/api-contract` defines the wire contract. The backend implements it; the apps consume generated clients. Changes to it are reviewed as API changes.
3. Apps never import from each other or from `services/*` directly — only from `packages/*`.
4. Future **modules** (scheduling, Rx, labs, …) and **adapters** (FHIR, IPS, terminologies) get their own top-level folders (`modules/`, `adapters/`) when the first one starts, and depend on `packages/domain` the same way.
5. Use **one language across the stack** so `packages/domain` can be shared as code, not just as a schema. The concrete language and toolchain are chosen in a follow-up ADR. Working assumption: TypeScript with a workspace-aware build tool (React for web, React Native for mobile, a Node runtime for the backend).

## Alternatives Considered

- **Polyrepo (one repo per app/service):** cleaner ownership lines, but every consent-model change would need coordinated releases across three repos at the stage where the model changes weekly. Rejected for now. The package boundaries above keep a later split possible.
- **Monorepo without a shared domain package (each app models its own types):** quicker to start, but invites three slightly different readings of "grant" and "category", which is exactly the drift this decision exists to prevent.
- **Schema-only sharing (e.g. OpenAPI/protobuf) across mixed languages:** keeps language freedom per component, but authorization logic (grant evaluation) would have to be reimplemented per language. Deferred, not excluded: the backend could move to another language later if `api-contract` stays the boundary.

## Consequences

### Positive
- One pull request can change the consent model, the backend enforcement and both UIs together.
- Grant-evaluation logic is written and tested once.
- The open-source contributor experience is simpler: one clone, one build.

### Trade-offs & Risks
- A single language constrains the backend's runtime choices. That is acceptable for Foundation and can be revisited behind `api-contract`.
- Monorepo CI must be incremental (build and test only what changed) or it will slow down as modules and adapters arrive.
- The `domain` package can become a dumping ground. Keep it free of I/O, persistence and UI concerns.

## Follow-ups

- ADR: language, runtime and build tooling (confirm or replace the TypeScript assumption).
- ADR: how the backend persists the domain model (database, append-only record store).
- Set up workspace tooling and incremental CI.
