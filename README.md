<img src="assets/icon.svg" width="64" height="64" alt="">

# Glanis

An open-source, decentralized, patient-centered Electronic Health Record (EHR) system with modern clinical UX.

- [Vision & Founding Intent](docs/vision.md)
- [Product Intent](docs/intent/README.md)
- [Agent quick start](AGENTS.md) · [Deployment](docs/deployment.md)

## Repository layout

| Path | What it is |
| ---- | ---------- |
| [`packages/domain`](packages/domain) | Record, taxonomy, identity and consent model; consent evaluation; canonical JSON, signatures and the audit chain. No I/O. |
| [`packages/api-contract`](packages/api-contract) | Effect Schema wire types and HttpApi definitions for the typed client, server and OpenAPI document. |
| [`packages/patient-core`](packages/patient-core) | The patient wallet engine: linking, verified sync, consent decisions, deliveries, encrypted storage format. |
| [`services/core`](services/core) | The provider node (Medical Data Core): PostgreSQL persistence, feeds, consent enforcement, retention, audit. |
| [`apps/clinician-web`](apps/clinician-web) | Clinician workspace (React + Vite). |
| [`apps/patient-mobile`](apps/patient-mobile) | Patient app (Expo / React Native). |
| [`e2e`](e2e) | Playwright browser and mobile-app E2E tests covering documented user journeys. |

Glanis is pre-production: patient linking and organization key trust use interim stand-ins that are not production-ready.

## Development

Tool versions (Node.js, pnpm) are pinned in [`mise.toml`](mise.toml). Install [mise](https://mise.jdx.dev), then `mise install` in the repository; `mise outdated` shows newer releases and `mise upgrade --bump` moves the pins.

```sh
pnpm install --frozen-lockfile
pnpm test            # unit, integration and end-to-end tests on in-process PGlite
pnpm --filter @glanis/e2e exec playwright install --only-shell chromium  # once per machine
pnpm test:e2e        # Playwright E2E tests across clinician-web and patient-mobile web
pnpm check           # formatting, lint and types (Vite+); `pnpm check:fix` applies the fixes
pnpm typecheck       # types again, with tsc
pnpm conformance:hermes   # bundles the golden-vector runner for a Hermes VM (CI runs it)
```

Run the whole system locally. The node uses an embedded PGlite database under `services/core/.data` and seeds two organizations with development clinicians:

```sh
pnpm dev:core        # provider node on http://localhost:4000
pnpm dev:clinician   # clinician workspace on http://localhost:5173
pnpm dev:patient     # patient app (Expo web)
```

Replay a day at the fictional Harbor Family Clinic and the next morning. It covers a booked visit, a walk-in left unsigned overnight, a cancellation, a no-show and a patient who links the app after the visit. A simulated laboratory also reports a result: a partial report reaches the chart and the app under the laboratory's name, and the physician signs a separate interpretation. The next morning the laboratory completes and corrects it. The physicians review each version with a signed note to the patient, and a nurse handles the follow-ups, including a patient without the app. Reports whose origin, patient or order is uncertain are held overnight, until the physician attaches one and rejects another. The physician also orders tests from that laboratory: a failed send is repeated after the overnight restart without a second order, and a cancelled or retracted visit leaves its order flagged. The physician prints a requisition for one order and records how another was settled with the laboratory. Every run starts from an empty clinic on disposable stores, with fictional patients and no network access:

```sh
pnpm clinic:replay            # plays it twice and fails if the outcomes differ
pnpm clinic:replay --seed 7   # other patients; a failure prints the seed to repeat
```

The scenario is [`harbor-day.ts`](services/core/src/test/replay/harbor-day.ts). It drives the API and the patient wallet, not the app screens.

To run the persistence and end-to-end tests against a real PostgreSQL as well (CI does both):

```sh
pnpm db:up           # PostgreSQL 19 on localhost:55432 via podman or docker
pnpm test:postgres
```

A development database written before ML-DSA-87 is refused at startup: delete `services/core/.data` and start again. Patient apps reset their wallet the same way. To regenerate the conformance vectors after a deliberate format change, run `pnpm --filter @glanis/core vectors`.

`pnpm dev:core` runs the node with `GLANIS_DEV=1`. For production, see the [deployment guide](docs/deployment.md).

## License

Glanis is licensed under the [Apache License 2.0](LICENSE).
