---
id: ADR-0008
title: Effect Architecture, Runtimes and the Polyglot Adapter Boundary
status: current
date: 2026-12-06
deciders: []
supersedes: ADR-0005
superseded_by: null
tags: [stack, tooling, mobile, repository, effect, interop]
---

# ADR-0008: Effect Architecture, Runtimes and the Polyglot Adapter Boundary

## Context

[ADR-0005](./0005-language-runtime-and-tooling.md) chose TypeScript end to end, with Hono, Zod, a hand-rolled typed client and one encrypted `wallet.sealed.json` document on the phone. Building Foundation on it showed four weaknesses:

- **The contract is three things kept in sync by hand.** Zod schemas, the route table, the Hono handlers and the client all describe the same API. Nothing generates OpenAPI, so an adapter in another language has no contract it can consume.
- **Errors, resources and dependencies are implicit.** Transactions, key access and clocks are threaded through ad-hoc `deps` objects. Typed failures and testable layers would make the consent invariants of [ADR-0003](./0003-consent-discovery-and-grants.md) easier to enforce.
- **Storage and key custody do not scale.** One sealed JSON document is rewritten on every change and has no room for attachments. Organization keys sit in PostgreSQL ([ADR-0006](./0006-node-persistence.md) §8).
- **[ADR-0001](./0001-monorepo-layout.md) rule 5 reads as "share TypeScript".** FHIR, HL7 v2 and DICOM adapters will be written in whatever language has the best library for each standard. What has to stay identical is the protocol, not the source code.

An architecture council kept TypeScript, Node.js 26, PostgreSQL, React 19 + Vite + TanStack Query and Expo, and chose to rebuild the core and the shared packages on [Effect](https://effect.website). Algorithms move to a pure CNSA 2.0 suite in [ADR-0009](./0009-post-quantum-cryptography-and-canonicalization.md), and key custody to [ADR-0010](./0010-key-custody-and-patient-recovery.md).

A compatibility spike on 2026-12-06 checked the claims below against the pinned toolchain: Node.js 26.14.0 with OpenSSL 3.5.9, pnpm 12.25.1, TypeScript 7.0.2 at the root and 6.0.3 in `apps/patient-mobile`, Expo SDK 58 (`expo` 58.1.x, `react-native` 0.88.1) and `hermes-compiler` 260318099.0.5. The results quoted here are from that spike.

## Decision

### 1. Language and the shared-logic contract (replaces ADR-0001 rule 5)

All first-party code stays **TypeScript** with `strict` and `noUncheckedIndexedAccess`. ADR-0001 rule 5 is reframed:

- **The hard contract is language-neutral.** It has three parts:
  - the **interoperable protocol specification**: object shapes, canonicalization, signing input and verification rules ([ADR-0009](./0009-post-quantum-cryptography-and-canonicalization.md));
  - the **OpenAPI 3.1 document** generated from `packages/api-contract`;
  - the **golden conformance vectors** published with the protocol.

  A component is compliant if it passes the vectors, whatever its language.
- **Shared TypeScript is the Foundation's implementation** of that contract: `packages/domain` (`grantCovers`, `canRead`, canonicalization, verification), used unchanged by the core, the clinician web app and the patient app. It is not the contract.

ADR-0001 rules 1–4 are unchanged. Rule 4's extension boundary is made concrete in §4.

### 2. Effect as the application framework

| Package | Version | Use |
| ------- | ------- | --- |
| `effect` | **4.2.0** | `Effect`, `Layer`, `Context`, `Schema` (`effect/Schema`), HTTP API (`effect/http-api`), HTTP client/server (`effect/http`), SQL (`effect/sql`) |
| `@effect/platform-node` | **4.2.0** | `NodeHttpServer`, `NodeRuntime` for `services/core` |
| `@effect/sql-pg` | **4.2.0** | PostgreSQL client. It ships its own wire-protocol implementation over `node:tls`, so the `pg` driver goes away |
| `@effect/sql-pglite` | **4.2.0** | PGlite client for development and tests, via the thin adapter below |
| `@effect/vitest` | **4.2.0** | Effect-aware Vitest helpers |

Version rules:

- **Pin exact versions in lockstep.** `effect` and every `@effect/*` package are pinned to the same exact version, `4.2.0`, with no caret. In 4.2.0 the `HttpApi*`, `OpenApi` and `SqlClient` modules are marked `@stability unstable`, so upgrades are deliberate, reviewed changes.
- **No v3-only packages.** In v4, the v3 packages `@effect/platform` (0.97.x) and `@effect/sql` (0.52.x) were folded into `effect` subpaths. Never add them.
- **4.2.0 is the `latest` npm dist-tag**, not an LTS release. `effect` v3 (3.22.6) is only published as `prev`.

What the spike verified:

- **End to end on Node 26.14.0.** `HttpApi`/`HttpApiGroup`/`HttpApiEndpoint` contract → `HttpApiBuilder` + `NodeHttpServer` + `PgliteClient` server → `HttpApiClient` + `FetchHttpClient` client. A typed `Schema.TaggedError` round-trips, an invalid payload gets `400`, and `OpenApi.fromApi` serves `openapi: 3.1.0`.
- **Typechecking.** The same code typechecks cleanly under TypeScript 7.0.2 and 6.0.3, with the repository's compiler flags, and also with `skipLibCheck: false`. PGlite then needs `@types/emscripten`.
- **`@effect/sql-pg` against `postgres:19`.** `jsonb`, `bytea` as a `Uint8Array` round trip, and `withTransaction` all work.

**Thin PGlite adapter.** `@effect/sql-pglite@4.2.0` depends on `@electric-sql/pglite@^0.5.17`, while the repository uses 0.6.1. The adapter is a small `Layer` that hands our own PGlite instance to `PgliteClient.layerFrom(PgliteClient.fromClient({ liveClient }))`. The spike confirmed this typechecks and runs queries on 0.6.1. Phase 1 decides whether a pnpm override can also remove the transitive 0.5.17 copy.

### 3. Services and layers

Each dependency on the outside world is an Effect service (`Context` tag) with at least one live layer and one test layer:

| Service | Lives in | Responsibility | Layers |
| ------- | -------- | -------------- | ------ |
| `Crypto` | interface and `CryptoNobleLive` in `packages/domain`; `CryptoNodeLive` in `services/core` | Hashing, ML-DSA-87 verify and seed-based sign, ML-KEM-1024, AES-256-GCM, HKDF, CSPRNG ([ADR-0009](./0009-post-quantum-cryptography-and-canonicalization.md) §6) | `CryptoNodeLive` (OpenSSL via `node:crypto`), `CryptoNobleLive` (`@noble/*`, for browser and Hermes) |
| `OrgSigner` | `services/core` | Signs as an organization without exposing the key; lists the organization's active and retired keys | memory (dev/test), sealed keyfile / TPM, KMS / PKCS#11 ([ADR-0010](./0010-key-custody-and-patient-recovery.md) §1) |
| `KeyVault` | `packages/patient-core` (interface), app (native layer) | Holds the patient's per-organization ML-DSA-87 seeds and signs with them | memory (tests), hardware-backed device layer ([ADR-0010](./0010-key-custody-and-patient-recovery.md) §2) |
| `WalletRepo` | `packages/patient-core` (interface), app (native layer) | Records, grants, checkpoints and cursors on the device | memory (tests), SQLCipher (§6), development-only web store |
| `AttachmentStore` | `packages/patient-core` and `services/core` | Encrypted binary attachments, outside the database rows | memory (tests), encrypted files (device), node storage (core) |
| `SqlClient` | `services/core` | PostgreSQL access | `PgClient` (production, CI), thin PGlite adapter (dev, tests) |

`packages/domain` stays free of I/O. It may depend on `effect`, which runs on all three runtimes, but never on `node:*`, the DOM or React Native APIs. Platform cryptography stays out of `packages/domain`. That rule from ADR-0005 holds: `CryptoNodeLive` lives in the core.

### 4. Wire contract and the out-of-process polyglot adapter boundary

- `packages/api-contract` defines the API with `effect/Schema` and `HttpApi`, replacing Zod and the hand-rolled route table and client.
  - The core implements it with `HttpApiBuilder`. Hono and `@hono/node-server` are removed.
  - The apps use `HttpApiClient`.
  - CI generates the **OpenAPI 3.1** document with `OpenApi.fromApi`, commits it as a **versioned artifact**, and fails the build when the API changes without a contract version bump.
- **Adapters run out of process.** FHIR, HL7 v2 and DICOM adapters, and any future community adapter:
  - run as separate processes or services outside `services/core`, in any language;
  - talk to the core only through the versioned `api-contract` / OpenAPI 3.1 interface;
  - never get database access, and never import `services/core` internals.

  An in-repo TypeScript adapter may still import `packages/domain` as a library ([ADR-0001](./0001-monorepo-layout.md) rule 4). This amends rule 4 in one respect only: adapters run out of process, never inside the core.
- **The core stays the only signer and audit authority.**
  - Adapters submit unsigned input: drafts, inbound documents, terminology mappings.
  - The core validates the input, applies consent, signs with `OrgSigner` and writes the audit event in its own transaction.
  - An adapter never holds an organization signing key and never appends to the audit log.
  - Adapters that verify Glanis signatures, for example when exporting signed records, must pass the conformance vectors of [ADR-0009](./0009-post-quantum-cryptography-and-canonicalization.md).
- Adapter traffic uses the node-to-node TLS profile of [ADR-0009](./0009-post-quantum-cryptography-and-canonicalization.md) §5 and authenticates as a named service principal with its own scopes.

### 5. `apps/clinician-web`: React SPA

- **Stack.** React 19, Vite, TanStack Query for server state, and **TanStack Router** for routing (new). The app stays idiomatic React. Effect appears only in a thin bridge: query and mutation functions run `HttpApiClient` effects through one shared `ManagedRuntime`, and typed errors are mapped to UI states.
- **SPA only.** No server-side rendering. The built static assets are served next to the core.
- **No local-first PHI cache.**
  - PHI is never written to persistent browser storage (IndexedDB, `localStorage`, Cache Storage).
  - TanStack Query keeps data in memory only, and it is cleared on logout.
- **Authentication: OIDC with a backend-for-frontend.**
  - The core acts as the OIDC confidential client (authorization code with PKCE) and issues a session cookie that is `HttpOnly`, `Secure` and `SameSite=Strict`.
  - The short-lived login-state cookie, which carries `state`, `nonce` and the PKCE verifier reference, is `HttpOnly`, `Secure`, `SameSite=Lax` and scoped to the callback path. The identity provider's redirect back is a cross-site navigation, and a `Strict` cookie would not be sent on it. The cookie is deleted on use.
  - No access or refresh token ever reaches browser JavaScript.
  - State-changing requests also require an exact `Origin` match.
  - This replaces the development API tokens.
- **Drafts-only resilience.**
  - The only offline tolerance is for in-progress drafts. Edits are autosaved to the core's mutable `drafts` table and are held in memory and retried during transient network failures, with a visible unsaved-changes state.
  - Sign-off always requires the server.

### 6. `apps/patient-mobile`: Expo with an encrypted SQLite wallet

- **Builds.** Expo SDK 58 with **Continuous Native Generation and development builds**. SQLCipher needs a native build, so Expo Go is no longer supported. The UI stays idiomatic React Native, and patient logic stays in `packages/patient-core` behind the services in §3.
- **Storage.** The single `wallet.sealed.json` document is replaced by:
  - an **SQLCipher database** that holds records, grants, checkpoints and cursors;
  - **encrypted attachment files**, each under its own random AES-256-GCM key, which is stored in the database.

  Key derivation and custody are set out in [ADR-0010](./0010-key-custody-and-patient-recovery.md) §2.
- **SQLCipher package:** `expo-sqlite` **~58.0.18**, enabled through its config plugin: `["expo-sqlite", { "useSQLCipher": true }]` in `app.json`.
  - **Verified:** `expo prebuild` writes `expo.sqlite.useSQLCipher=true` to `android/gradle.properties` and `"expo.sqlite.useSQLCipher": "true"` to `ios/Podfile.properties.json`.
  - **Bundled versions:** the package vendors SQLCipher 4.17.0 on SQLite 3.53.3. Android uses OpenSSL (`io.github.ronickg:openssl:3.3.2-1`), iOS uses CommonCrypto.
  - **Keying:** run `PRAGMA key = "x'<64 hex chars>'"`, a raw 256-bit key that skips SQLCipher's PBKDF2, immediately after opening and before any schema read or migration.
  - **Extra connections:** `withExclusiveTransactionAsync()` opens a second connection that is not keyed, so it is not used unless that connection is keyed explicitly.
  - **Not verified (Phase 4 gate):** compiling the native code. The gate is a device or emulator build in which `PRAGMA cipher_version` reports `4.17.0` and the database file cannot be opened without the key.
  - **Fallback:** if `expo-sqlite` fails the gate, `@op-engineering/op-sqlite` 19.0.7 (SQLCipher 4.19.0, configured by `"op-sqlite": { "sqlcipher": true }` in `package.json`). It was not chosen first because it is third-party and is not versioned with the Expo SDK.
- **Web target.** SQLCipher is not available on web. The Expo web build stays a development convenience with its "development build" banner. It is not a supported way to hold records.
- **Deep imports only.**
  - Code that Metro bundles (`apps/patient-mobile` and the packages it imports) must use deep subpath imports: `effect/Effect`, `effect/Schema`, `effect/http-api/HttpApiClient`, and so on. It must never use the `effect` or `effect/http-api` barrels.
  - Metro does not tree-shake. In the spike, barrel imports grew the Android Hermes bundle from 2.6 MB to **21 MB**, because they pulled in the embedded Scalar (5 MB) and Swagger (2 MB) UIs. Deep imports gave **4.4 MB**.
  - Biome `noRestrictedImports` enforces this, and CI checks a bundle-size budget.
- **Verified with Effect and noble.** `apps/patient-mobile` typechecks under TypeScript 6.0.3 with `effect` 4.2.0 and `@noble/post-quantum` imported, and `expo export --platform android|ios` produces Hermes bytecode (HBC v99).

### 7. Hermes conformance in CI

The golden vectors ([ADR-0009](./0009-post-quantum-cryptography-and-canonicalization.md) §7) run on the **Hermes VM** as well as on Node and a browser. npm ships only the `hermesc` compiler, not the VM, so CI builds the VM. This recipe was run in the spike:

1. **Find the tag.** Read the `hermes-compiler` version from the lockfile (now `260318099.0.5`). The tag is `hermes-v<version>`. The VM's bytecode version must match `hermesc`'s, which is HBC v99.
2. **Restore the cache.** Use the `hermes` binary cached under the key `hermes-<tag>-<runner os>`. On a cache miss, build it on Ubuntu 24.04 with `cmake`, `ninja-build`, `g++` and `libicu-dev`:
   ```sh
   git clone --depth 1 --branch hermes-v260318099.0.5 https://github.com/facebook/hermes.git
   cmake -S hermes -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DHERMES_ENABLE_TEST_SUITE=OFF
   cmake --build build --target hermes hermesc
   ```
   This took 1 min 48 s on 8 cores. Expect longer on GitHub-hosted runners, which is why the binary is cached.
3. **Bundle the conformance runner.** Use esbuild, not Metro:
   ```sh
   esbuild conformance.hermes.ts --bundle --format=iife --target=es2022 \
     --conditions=react-native,import --main-fields=module,main --outfile=conf.js
   ```
4. **Run it**, from source and as optimized bytecode compiled with the npm `hermesc`:
   ```sh
   hermes conf.js
   hermesc -O -emit-binary -out conf.hbc conf.js
   hermes -b conf.hbc
   ```

What the Hermes command-line VM has:

- **Present:** `console`, `TextEncoder`/`TextDecoder`, `setTimeout`, `atob` and `String.prototype.isWellFormed`.
- **Missing:** `crypto`, `queueMicrotask`, `structuredClone`, `AbortController` and `URL`.

The runner installs a **deterministic `crypto.getRandomValues` stub**, so this job gives **no RNG coverage**. The vectors are deterministic by construction. `HttpApiClient` cannot run on the bare VM, so the job covers the protocol logic: `Schema`, `Effect` (including `Effect.sleep`) and cryptography. The real React Native RNG and networking paths are covered by device tests.

In the spike, every vector generated by Node passed on Hermes, both from source and from `-O` bytecode: key derivation from seed, ML-DSA-87 verification with and without context, ML-KEM-1024 decapsulation, SHA-384, lone-surrogate detection, `Schema` decode and `Effect.runPromise`.

### 8. `services/core` packaging and operations

- **Production builds drop `tsx`.**
  - `services/core` is bundled with esbuild (`--platform=node --format=esm`, with dependencies external) into `dist/`.
  - The bundle ships as an **OCI image** on the official Node.js 26 runtime, running as a non-root user.
  - `tsx` remains a development tool only.
- **PostgreSQL backup and restore** are documented, scripted operations: base backup plus WAL archiving, for example pgBackRest or `pg_basebackup`. CI includes a restore test. Organization key material is never part of a database backup ([ADR-0010](./0010-key-custody-and-patient-recovery.md) §1).
- **Row-level security as a backstop.** Every table keyed by `organization_id` gets an RLS policy that compares it with a transaction-local setting.
  - `orgTransaction` sets the setting with `SET LOCAL`.
  - Migrations run as a separate **owner role**, either at start-up over a dedicated connection or as a release step.
  - The core serves requests as an **application role** that owns no tables and does not have `BYPASSRLS`.
  - The tables also use `FORCE ROW LEVEL SECURITY`, so even the owner role is subject to the policies.
  - This amends how [ADR-0006](./0006-node-persistence.md) §2 applies migrations.
  - Repository filters stay the primary control ([ADR-0006](./0006-node-persistence.md) §1). RLS catches the query that forgets one.
  - **Lookups that come before the organization is known** go through narrow `SECURITY DEFINER` functions. Device-token, link-code and session lookups only learn the organization from the credential. Each function takes a credential hash and returns only `(organization_id, principal)`.
    - The functions are owned by a dedicated `NOLOGIN` lookup role.
    - Because of `FORCE ROW LEVEL SECURITY`, a function owner is still filtered by the policies. Each credential table therefore has one extra policy `TO` that role, which allows the hash lookup it needs.
    - The lookup role can call nothing else and read nothing else.
  - **Sweeps across organizations,** such as expiry, list the organizations through a function owned by that role, with a policy for it on `organizations`. They then process each organization in its own `orgTransaction`.

### 9. Tooling

These parts of ADR-0005 §4 stay in force:

- **mise** pins Node.js 26.14.0 and pnpm 12.25.1 in `mise.toml`, and CI uses `jdx/mise-action`.
- **pnpm** workspaces use an isolated `node_modules` layout.
- **TypeScript is used for type checking only**: 7.0.2 at the root, and 6.0.3 in `apps/patient-mobile` as Expo requires.
- **Vitest** is used for tests, with `@effect/vitest` for Effect code.
- **Biome** handles linting and formatting.
- **GitHub Actions** runs install, lint, typecheck and tests on PGlite and PostgreSQL. CI adds the OpenAPI drift check, the Hermes and browser conformance jobs, and the mobile bundle-size budget.

## Alternatives Considered

- **Keep Hono and Zod (ADR-0005):** works, but leaves the contract, client and OpenAPI as hand-synchronized artifacts, and errors and dependencies stay implicit.
- **Effect v3 (3.22.x) with `@effect/platform` 0.97:** stable today, but it is the `prev` line. Starting on it means migrating to v4 later.
- **tRPC or ts-rest:** good TypeScript ergonomics, but they don't make an OpenAPI 3.1 contract the primary artifact for non-TypeScript adapters.
- **In-process adapters (plugins loaded into the core):** lower latency, but an adapter bug or dependency would run with the core's database and key access, and adapters would have to be TypeScript.
- **Next.js or another SSR framework for clinician-web:** SSR would need a server that renders PHI and handles sessions next to the core, and it brings no benefit to an authenticated, data-heavy SPA.
- **A local-first PHI cache in the browser:** better offline support, but there is no hardware-backed key store in the browser to protect PHI at rest.
- **`op-sqlite` as the primary SQLCipher package:** newer SQLCipher (4.19.0), but third-party and not versioned with the Expo SDK. It remains the fallback.
- **Node native type stripping (`node src/main.ts`) in production:** Node 26 runs the spike's `.ts` files directly, but it would need explicit `.ts` import specifiers and erasable-only syntax across the workspace. Bundling is simpler and reproducible.

## Consequences

### Positive
- One `HttpApi` definition gives the server, the typed client and an OpenAPI 3.1 document that adapters in any language can use.
- Typed errors and layers make the consent and transaction invariants explicit and testable with in-memory layers.
- The protocol, not TypeScript, is the interoperability contract, and every runtime proves conformance with the same vectors.
- The patient wallet becomes an indexed, encrypted database with attachments, not a document rewritten in full on each change.

### Trade-offs & Risks
- Effect is a large framework with its own idioms, which is a learning cost for contributors.
- `HttpApi`, `OpenApi` and `SqlClient` are still `@stability unstable` in 4.2.0. The exact pins make upgrades deliberate, but upgrades may still need code changes.
- Metro's lack of tree-shaking makes import discipline a correctness concern for bundle size. Lint and a size budget enforce it.
- Development builds replace Expo Go, so contributors need native toolchains or EAS builds to run the patient app on a device.
- Building Hermes in CI adds a cached native build step.
- SQLCipher's native build is unverified until the Phase 4 gate.

## Follow-ups

- Phase 1: add `effect` 4.2.0 and the `@effect/*` packages, the `Crypto` service and the conformance vectors with Node, browser and Hermes CI jobs, plus the deep-import lint rule and the bundle budget.
- Phase 2: port `api-contract` to `Schema` and `HttpApi`, port the core to `HttpApiBuilder` and `@effect/sql-pg`, and remove Hono, Zod and `pg`.
- Phase 4: SQLCipher wallet and attachment store, the native build gate (§6), and device tests for RNG and networking.
- Phase 5: OCI image, backup and restore runbook with a CI restore test, and RLS policies.
- Update source comments that cite ADR-0005 §1 and §3 when the code they describe is replaced.
