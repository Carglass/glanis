# Architecture Decision Records (ADRs)

This directory contains Architecture Decision Records for **Glanis**. Each ADR documents a significant architectural or design decision, the context that led to it, the options considered, and the resulting trade-offs.

## Naming & Workflow

- Files are numbered sequentially: `NNNN-short-kebab-title.md` (starting at `0001`).
- Use [0000-template.md](./0000-template.md) with its YAML frontmatter (`id`, `title`, `status`, `date`, `deciders`, `supersedes`, `superseded_by`, `tags`) when drafting a new ADR.
- Valid `status` values: `current`, `deprecated`, `superseded` (any ADR committed to `main` is `current` by default).
- Do not silently rewrite decisions on `main`—create a new ADR with `supersedes: ADR-XXXX` and update the old ADR's `status: superseded` and `superseded_by: ADR-YYYY` so the project preserves its reasoning history.

## Foundation Use Cases

ADRs refer to these by number:

1. **Clinician captures health data**: authoring and signing off records.
2. **Clinician requests access to a health data category**: discovery, the request itself, and reading the data once it is granted.
3. **Patient views their health data**: the synced copy on the patient's device.
4. **Patient authorizes access**: grants, revocation and transparency.

## Index

| ID | Title | Status | Date |
| -- | ----- | ------ | ---- |
| [ADR-0001](./0001-monorepo-layout.md) | Monorepo Layout with a Shared Domain Package | current | 2026-11-28 |
| [ADR-0002](./0002-patient-custody-and-sync.md) | Dual Custody — Node-Authoritative Records, Patient-Held Replica | current | 2026-11-28 |
| [ADR-0003](./0003-consent-discovery-and-grants.md) | Consent Model — Discovery, Requests and Grants | current | 2026-11-28 |
| [ADR-0004](./0004-category-taxonomy.md) | Health Data Category Taxonomy and Sensitivity Labels | current | 2026-11-28 |
| [ADR-0005](./0005-language-runtime-and-tooling.md) | TypeScript End to End — Language, Runtimes and Tooling | superseded | 2026-11-30 |
| [ADR-0006](./0006-node-persistence.md) | Provider Node Persistence — PostgreSQL with Append-Only Tables | current | 2026-11-30 |
| [ADR-0007](./0007-interim-linking-and-key-directory.md) | Interim Patient Linking and Organization Key Directory | current | 2026-11-30 |
| [ADR-0008](./0008-effect-architecture-and-polyglot-boundary.md) | Effect Architecture, Runtimes and the Polyglot Adapter Boundary | current | 2026-12-06 |
| [ADR-0009](./0009-post-quantum-cryptography-and-canonicalization.md) | Post-Quantum Cryptography (CNSA 2.0) and Canonicalization | current | 2026-12-06 |
| [ADR-0010](./0010-key-custody-and-patient-recovery.md) | Key Custody and Patient Wallet Recovery | current | 2026-12-06 |
