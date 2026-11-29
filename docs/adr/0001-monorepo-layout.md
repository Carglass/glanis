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

The [Foundation use cases](./README.md#foundation-use-cases) cut across all three. The consent contract (what a grant is, what a category is, what a record looks like) must be identical in the backend that enforces it, the clinician app that requests it and the patient app that issues it. Drift between them would be a privacy bug, not a cosmetic one.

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

1. `packages/domain` is the **single source of truth** for the record, category, grant and provenance types and for pure functions such as grant evaluation (`grantCovers`, `canRead`; [ADR-0003](./0003-consent-discovery-and-grants.md) §5). Apps and services depend on it; it depends on nothing in the repo.
2. `packages/api-contract` defines the wire contract. The backend implements it; the apps consume generated clients. Changes to it are reviewed as API changes.
3. Apps never import from each other or from `services/*` directly — only from `packages/*`.
4. Future **modules** (scheduling, Rx, labs, …) and **adapters** (FHIR, IPS, terminologies) get their own top-level folders (`modules/`, `adapters/`) when the first one starts. In-repo modules and adapters may import `packages/domain`. The **stable extension boundary** for community or external modules and adapters is `packages/api-contract` plus versioned domain schemas, which don't depend on any language. They are never required to share the monorepo's language.
5. The grant evaluation and record verification logic should be **written once and shared as code** between the apps and the core. A single language makes that easiest. This ADR does not choose it: the follow-up stack ADR weighs it against mobile (keystore, encrypted local storage) and self-hosting needs. Until then, `packages/domain` stays free of I/O, so the choice remains open.

## Alternatives Considered

- **Polyrepo (one repo per app/service):** cleaner ownership lines, but every consent-model change would need coordinated releases across three repos at the stage where the model changes weekly. Rejected for now. The package boundaries above keep a later split possible.
- **Monorepo without a shared domain package (each app models its own types):** quicker to start, but invites three slightly different readings of "grant" and "category", which is exactly the drift this decision exists to prevent.
- **Schema-only sharing (e.g. OpenAPI/protobuf) across mixed languages:** each component keeps its own language freedom, but grant evaluation and signature verification would have to be reimplemented in every language. This is not the default for first-party code, but it remains the contract for external extensions (rule 4).

## Consequences

### Positive
- One pull request can change the consent model, the backend enforcement and both UIs together.
- Grant-evaluation logic is written and tested once.
- The open-source contributor experience is simpler: one clone, one build.

### Trade-offs & Risks
- Sharing domain code ties the apps and the core together. If they end up in different languages, the shared logic needs a portable form, such as a compiled library or a conformance test suite.
- Monorepo CI must be incremental (build and test only what changed) or it will slow down as modules and adapters arrive.
- The `domain` package can become a dumping ground. Keep it free of I/O, persistence and UI concerns.

## Follow-ups

- ADR: language, runtime and build tooling for the apps and the core.
- ADR: how the backend persists the domain model (database, append-only record store).
- Set up workspace tooling and incremental CI.
