<img src="assets/icon.svg" width="64" height="64" alt="">

# Glanis

An open-source, decentralized, patient-centered Electronic Health Record (EHR) system with modern clinical UX.

- [Vision & Founding Intent](docs/vision.md)
- [Documentation & ADRs](docs/README.md)
- [Foundation Prototype Findings](docs/prototype-findings.md)

## Foundation Prototype (ADRs 0001–0004)

This branch contains a working TypeScript prototype of the Foundation slice defined in [ADR-0001](docs/adr/0001-monorepo-layout.md)–[ADR-0004](docs/adr/0004-category-taxonomy.md):

- `packages/domain` — I/O-free domain types, IPS-aligned category taxonomy & sensitivity labels, Ed25519 signing/verification, audit chain verification, and pure `grantCovers` / `canRead` evaluators.
- `packages/api-contract` — Shared wire DTOs and typed HTTP client (`GlanisApiClient`).
- `services/core` — Medical Data Core backend hosting two isolated organizations (`org-a` Harbor Clinic, `org-b` City Hospital) on one node with drafts/sign-off, per-patient change feeds, linking, manifests, requests, grant/delivery verification, seal-vs-delete retention, and a hash-chained audit log.
- `apps/clinician-web` — Minimal clinician web workspace (port `5173`).
- `apps/patient-mobile` — Mobile-formatted patient wallet web app with local longitudinal store, per-org keys, withheld-record warnings, and revocation (port `5174`).

### How to run

Requires **Node.js >= 20** and **npm**.

```bash
# 1. Install dependencies across all workspaces
npm install

# 2. Build all packages, core service, and both web apps
npm run build

# 3. Run all unit tests and the 7-step Foundation E2E test
npm test

# 4. Run the standalone 7-step ADR-0003 §9 E2E demo script with step-by-step output
npm run demo:script
```

To try the interactive UIs locally, run each in a separate terminal:

```bash
# Terminal 1 — Medical Data Core backend (http://localhost:4000)
npm run dev:core

# Terminal 2 — Clinician Web Workspace (http://localhost:5173)
npm run dev:clinician

# Terminal 3 — Patient Mobile Wallet (http://localhost:5174)
npm run dev:patient
```
