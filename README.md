<img src="assets/icon.svg" width="64" height="64" alt="">

# Glanis

An open-source, decentralized, patient-centered Electronic Health Record (EHR) system with modern clinical UX.

- [Vision & Founding Intent](docs/vision.md)
- [Documentation & ADRs](docs/README.md)

## Repository layout

| Path | What it is |
| ---- | ---------- |
| [`packages/domain`](packages/domain) | Record, taxonomy, identity and consent model; `grantCovers` / `canRead`; canonical JSON, signatures and the audit chain. No I/O. |
| [`packages/api-contract`](packages/api-contract) | Zod wire schemas, the route table and a typed client derived from it. |
| [`packages/patient-core`](packages/patient-core) | The patient wallet engine: linking, verified sync, consent decisions, deliveries, encrypted storage format. |
| [`services/core`](services/core) | The provider node (Medical Data Core): PostgreSQL persistence, feeds, consent enforcement, retention, audit. |
| [`apps/clinician-web`](apps/clinician-web) | Clinician workspace (React + Vite). |
| [`apps/patient-mobile`](apps/patient-mobile) | Patient app (Expo / React Native). |

The stack and its reasons are in [ADR-0008](docs/adr/0008-effect-architecture-and-polyglot-boundary.md), which supersedes [ADR-0005](docs/adr/0005-language-runtime-and-tooling.md). Phase 1 has landed: the domain signs with ML-DSA-87 over strict RFC 8785 JSON through an Effect `Crypto` service, checked against golden vectors on Node and Hermes. The HTTP layer and persistence still follow ADR-0005 (Hono, Zod, `pg`) until the later ADR-0008 phases land. Post-quantum cryptography and canonicalization are in [ADR-0009](docs/adr/0009-post-quantum-cryptography-and-canonicalization.md), key custody and patient recovery in [ADR-0010](docs/adr/0010-key-custody-and-patient-recovery.md), persistence in [ADR-0006](docs/adr/0006-node-persistence.md), and the interim linking and key-trust stand-ins in [ADR-0007](docs/adr/0007-interim-linking-and-key-directory.md). Glanis is pre-production: see ADR-0007 for what is not production-ready.

## Development

Repository instructions for coding agents are in [`AGENTS.md`](AGENTS.md).

Tool versions (Node.js, pnpm) are pinned in [`mise.toml`](mise.toml). Install [mise](https://mise.jdx.dev), then `mise install` in the repository; `mise outdated` shows newer releases and `mise upgrade --bump` moves the pins.

```sh
pnpm install
pnpm test            # unit, integration and end-to-end tests on in-process PGlite
pnpm lint && pnpm typecheck
pnpm conformance:hermes   # bundles the golden-vector runner for a Hermes VM (CI runs it)
```

Run the whole system locally. The node uses an embedded PGlite database under `services/core/.data` and seeds two organizations with development clinicians:

```sh
pnpm dev:core        # provider node on http://localhost:4000
pnpm dev:clinician   # clinician workspace on http://localhost:5173
pnpm dev:patient     # patient app (Expo); press w for web, or open in Expo Go
```

To run the persistence and end-to-end tests against a real PostgreSQL as well (CI does both):

```sh
pnpm db:up           # PostgreSQL 19 on localhost:55432 via podman or docker
pnpm test:postgres
```

A development database written before ML-DSA-87 (ADR-0009) is refused at startup: delete `services/core/.data` and start again. Patient apps reset their wallet the same way. To regenerate the conformance vectors after a deliberate format change, run `pnpm --filter @glanis/core vectors`: keys and expected results are fixed, but signatures and KEM ciphertexts are made by Node's OpenSSL with fresh randomness (ML-DSA-87 signing is hedged), so those values change on every run.

`pnpm dev:core` runs the node with `GLANIS_DEV=1`. Without it (in production) the node requires `DATABASE_URL=postgres://…`, never seeds development accounts and does not expose the development endpoints.

## License

Glanis is licensed under the [Apache License 2.0](LICENSE).
