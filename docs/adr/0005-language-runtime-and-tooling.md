---
id: ADR-0005
title: TypeScript End to End — Language, Runtimes and Tooling
status: superseded
date: 2026-11-30
deciders: []
supersedes: null
superseded_by: ADR-0008
tags: [stack, tooling, mobile, repository]
---

# ADR-0005: TypeScript End to End — Language, Runtimes and Tooling

## Context

[ADR-0001](./0001-monorepo-layout.md) rule 5 wants grant evaluation and record verification **written once and shared as code** between the patient app, the clinician app and the core, and defers the language choice to this ADR. It names two constraints to weigh:

- **Mobile:** the patient app needs the platform keystore and encrypted local storage ([ADR-0002](./0002-patient-custody-and-sync.md) §4).
- **Self-hosting:** provider nodes are run by clinics of every size, often without a dedicated operations team.

The shared logic is security-critical: canonical serialization, Ed25519 signatures, `grantCovers` and `canRead`. Two implementations that disagree on one byte of a canonical form, or on one evaluation rule, are a privacy bug.

## Decision

### 1. One language: TypeScript (strict)

All first-party code (`packages/*`, `services/core`, `apps/*`) is TypeScript with `strict` and `noUncheckedIndexedAccess`. `packages/domain` is plain TypeScript with no platform APIs, so the **same source** runs in Node (core), browsers (clinician web) and Hermes (patient app). It is consumed as source, not as a prebuilt library, so there is nothing to keep in sync.

Cryptography uses the audited, dependency-free **`@noble/curves` (Ed25519)** and **`@noble/hashes` (SHA-256)**, which run unchanged on all three runtimes. Platform crypto APIs (`node:crypto`, WebCrypto) are not used in `packages/domain`, because their availability differs per platform. The only platform requirement is a CSPRNG behind `crypto.getRandomValues`, which React Native gets from `react-native-get-random-values`.

### 2. Runtimes and frameworks

| Component | Choice |
| --------- | ------ |
| `services/core` | Node.js 26 LTS, [Hono](https://hono.dev) HTTP framework on `@hono/node-server` |
| `apps/clinician-web` | React + Vite, TanStack Query for server state |
| `apps/patient-mobile` | **Expo (React Native)**, SDK 58, Hermes engine |
| Wire contract (`packages/api-contract`) | [Zod](https://zod.dev) schemas plus a route table; the core validates against it and the typed client is derived from it |
| Patient engine (`packages/patient-core`) | Platform-agnostic TypeScript: sync, consent, delivery, encrypted wallet format |

`packages/patient-core` is added under rule 3 of ADR-0001: the patient app's logic (sync, signing grants, deliveries) is kept out of the UI so it can be tested against a real node without a device.

### 3. Mobile keystore and encrypted local storage

The patient app keeps its whole local store (records, per-organization keys, grants, checkpoints) in one **wallet** document:

- A random 256-bit **data key** is generated on first launch and stored with `expo-secure-store` (iOS Keychain, Android Keystore-backed encrypted storage).
- The wallet is encrypted with **XChaCha20-Poly1305** (`@noble/ciphers`) under that key and written to the app's private document directory with `expo-file-system`.
- Per-organization patient secret keys live only inside the encrypted wallet. They never leave the device.

The web target of the Expo app is a **development convenience** (fast iteration, screenshots in CI-less environments). It has no platform keystore, so it stores the wallet unencrypted in browser storage and shows a persistent "development build" banner. It is not a supported way for patients to hold records.

### 4. Tooling

- **mise** pins the toolchain (Node.js, pnpm) in `mise.toml` at the repository root. Developers and CI install exactly those versions; `mise outdated` and `mise upgrade --bump` keep them current.
- **pnpm** workspaces with an isolated `node_modules` layout, so packages can only import what they declare. Expo SDK 58's Metro resolves the workspace's TypeScript sources and isolated dependencies without hoisting.
- **TypeScript** for type checking only (`noEmit`); `tsx` runs the core in development; Vite and Metro bundle the apps.
- **Vitest** for unit, integration and end-to-end tests.
- **Biome** for linting and formatting, a single fast tool instead of ESLint plus Prettier.
- **GitHub Actions** runs install, lint, typecheck and tests on every pull request, including the persistence tests against a real PostgreSQL ([ADR-0006](./0006-node-persistence.md)).

## Alternatives Considered

- **Rust core with the domain compiled to WebAssembly and to native mobile libraries:** strong memory safety and one implementation, but a much slower iteration loop while the consent model is still changing weekly, a harder contributor story, and FFI bindings to maintain on three platforms. It stays an option for `packages/domain` later, behind the same conformance tests.
- **Kotlin Multiplatform for the domain:** good mobile story, but the web clinician app and the core would need a JS target or a JVM backend, adding a second toolchain for no gain over TypeScript.
- **Go or Java core with TypeScript apps:** solid backends, but grant evaluation and signature verification would be implemented twice, which is exactly what ADR-0001 rule 5 avoids.
- **Native iOS (Swift) and Android (Kotlin) patient apps:** best platform fit, but two more implementations of the shared domain logic.
- **Flutter for the patient app:** good UX toolkit, but Dart would again need its own copy of the domain logic.
- **Express or Fastify instead of Hono:** both mature; Hono is smaller, built on web-standard `Request`/`Response`, and can be exercised in tests without opening a socket.
- **ESLint and Prettier instead of Biome:** larger plugin ecosystem, two tools and much slower. We don't need the plugins yet.

## Consequences

### Positive
- `grantCovers`, `canRead`, canonical serialization and signature checks are one implementation, tested once, and run identically on every component.
- A contributor needs one toolchain, Node and pnpm, installed at the pinned versions by `mise install`.
- Self-hosting a node is "run a Node service next to PostgreSQL", well-understood operationally.

### Trade-offs & Risks
- JavaScript number and string semantics are easy to get subtly wrong in canonical forms. The canonical serializer rejects anything ambiguous, and its output is pinned by tests. A future non-TypeScript implementation must pass the same vectors.
- Pure-JS cryptography is slower than native. It is fast enough for per-record signatures; bulk operations may later need native acceleration.
- Expo upgrades are frequent. Staying close to the current SDK is an ongoing cost.
- The web build of the patient app must never be mistaken for a supported deployment.

## Follow-ups

- Publish canonical-serialization and signature test vectors as a conformance suite for external modules and adapters (ADR-0001 rule 4).
- Clinician authentication (OIDC) to replace development API tokens.
- Native end-to-end tests of the patient app on device farms or emulators in CI.
