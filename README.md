<img src="assets/icon.svg" width="64" height="64" alt="">

# Glanis

An open-source, decentralized, patient-centered Electronic Health Record (EHR) system with modern clinical UX.

- [Vision & Founding Intent](docs/vision.md)
- [Product Intent](docs/intent/README.md)

## Repository layout

| Path | What it is |
| ---- | ---------- |
| [`packages/domain`](packages/domain) | Record, taxonomy, identity and consent model; `grantCovers` / `canRead`; canonical JSON, signatures and the audit chain. No I/O. |
| [`packages/api-contract`](packages/api-contract) | Zod wire schemas, the route table and a typed client derived from it. |
| [`packages/patient-core`](packages/patient-core) | The patient wallet engine: linking, verified sync, consent decisions, deliveries, encrypted storage format. |
| [`services/core`](services/core) | The provider node (Medical Data Core): PostgreSQL persistence, feeds, consent enforcement, retention, audit. |
| [`apps/clinician-web`](apps/clinician-web) | Clinician workspace (React + Vite). |
| [`apps/patient-mobile`](apps/patient-mobile) | Patient app (Expo / React Native). |

The domain signs with ML-DSA-87 over strict RFC 8785 JSON through an Effect `Crypto` service, checked against golden vectors on Node and Hermes. Glanis is pre-production: patient linking and organization key trust use interim stand-ins that are not production-ready.

## Development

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

A development database written before ML-DSA-87 is refused at startup: delete `services/core/.data` and start again. Patient apps reset their wallet the same way. To regenerate the conformance vectors after a deliberate format change, run `pnpm --filter @glanis/core vectors`: keys and expected results are fixed, but signatures and KEM ciphertexts are made by Node's OpenSSL with fresh randomness (ML-DSA-87 signing is hedged), so those values change on every run.

`pnpm dev:core` runs the node with `GLANIS_DEV=1`. Without it (in production) the node requires `DATABASE_URL=postgres://…`, never seeds development accounts and does not expose the development endpoints.

### Run a clinic day

On a fresh development database, Northside Hospital has all four staff roles. Use **Sign out** to switch staff. Browser tabs share one staff session.

1. As Alex Chen (admin), open **Scheduling**. Add an appointment type and a weekly block for Dr. Lucas Brandt. Enable patient booking for the type if needed. **Practice** manages staff access, audit exports, and visit note templates.
2. As Sam Patel (receptionist), register a patient. Search by name, birth date, MRN, phone, or email. Issue a link code if the patient wants to use the app. Use **Calendar** for bookings, check-in, and walk-ins.
3. In the Patient App, link Northside in **Settings**. Use **Visits** to book, change, cancel, or check in. The clinic can require a daily code and restrict the check-in window.
4. As Ines Moreau (nurse), open **Unsigned encounters**, room the patient, and complete rooming. The reason for visit seeds the note.
5. As Dr. Lucas Brandt (physician), start the visit, document the assessment and plan, review the outputs, then sign. Reopen the visit from **Visits** in the chart for addenda. The patient can sync the signed records.

Orders and prescriptions signed here are local records. Arrange transmission to the receiving service separately. A wrong-patient retraction removes the record from the linked wallet on sync. It cannot recall copies already shared outside the clinic.

Drafts autosave to the node. Until a save succeeds, edits live in the current tab. Keep it open during an outage. If the session expires, unlock with the same account. For unsaved work with OIDC, finish sign-in in the new tab and return to the original tab to resume.

## License

Glanis is licensed under the [Apache License 2.0](LICENSE).
