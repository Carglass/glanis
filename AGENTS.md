# AGENTS.md

- Glanis is early-stage and has no users. Make breaking changes freely. User-impact measurement and backward compatibility are unnecessary at this stage.
- Agents own the codebase and make technical decisions independently.

## Start with the task

- Start with the [workspace layout](README.md#repository-layout). For cross-app behavior, read [a clinic visit](services/core/src/test/clinic-day.e2e.test.ts) or [cross-clinic sharing](services/core/src/test/foundation.e2e.test.ts).
- Trace an operation from its test through the contract, callers and handler. For example, run `rg -n 'signOffDraft' apps packages services -g '*.ts' -g '*.tsx'`.
- Check [product intent](docs/intent/README.md) for goals and constraints. It includes planned workflows. Confirm current behavior in source and tests before assuming a feature exists.
- Follow the nearest implementation. Keep shared rules in the domain, wire definitions in the API contract, provider operations in Core and wallet operations in patient-core. Both apps consume these through workspace packages. Use Effect submodule imports in mobile dependencies (see the [lint rules](vite.config.ts)).

## Verify from the repository root

Use [mise](mise.toml) for the pinned toolchain. In a fresh checkout run `mise install` and `mise exec -- pnpm install --frozen-lockfile`. Prefix the commands below with `mise exec --` if mise is inactive.

- Iterate with a file filter such as `pnpm test services/core/src/test/clinic-day.e2e.test.ts`, or `pnpm test:changed` for every test that imports what you changed since `origin/main`. Run the full suite once before you push, and one suite at a time: each already uses every core, so two together only slow each other down. Leave the PostgreSQL run to CI unless you changed SQL, roles or the database layer. For the full check, run `pnpm check` (formatting, lint and types; `pnpm check:fix` applies fixes), `pnpm typecheck`, `pnpm test` and `pnpm test:e2e` for the workspace.
- The toolchain is [Vite+](https://viteplus.dev): one root [vite.config.ts](vite.config.ts) configures tests, lint and formatting. Import test APIs from `vite-plus/test`, and run TypeScript files with `pnpm exec vpx <file>`. Its version is pinned in the [pnpm catalog](pnpm-workspace.yaml); move `vite-plus` and `vite` there together with `pnpm dlx --package=vite-plus@<version> vp migrate`.
- `pnpm typecheck` also runs the [Effect diagnostics](https://github.com/Effect-TS/tsgo), and every enabled rule is an error. The rules and the unstable Effect modules we allow are in [tsconfig.base.json](tsconfig.base.json). Fix the code instead of lowering a rule. When a rule is wrong for one line, use `// @effect-diagnostics-next-line <rule>:off` with the reason above it. Decode SQL rows with `rowsOf` from [rows.ts](services/core/src/repos/rows.ts), not a type argument on `sql`. `pnpm install` patches the workspace TypeScript so editors that use it show the same errors.
- For generated OpenAPI changes, bump `CONTRACT_VERSION` in [api.ts](packages/api-contract/src/api.ts), run `pnpm openapi` and check with `pnpm openapi:check --check-version origin/main`.
- For Core API behaviour seen from outside, run `rapide run` (or one scenario, `rapide run .rapide/features/walk-in.feature:10`). [rapide](https://github.com/Carglass/rapide) starts Core with `GLANIS_DEV=1` and runs the Gherkin scenarios in [.rapide/features](.rapide/features). The domain steps live in [.rapide/steps](.rapide/steps), and `rapide steps` lists every step. A failure shows the request, the response, the mismatch and the evidence folder. Install rapide with `go install github.com/Carglass/rapide/cmd/rapide@<RAPIDE_VERSION from CI>`.
- For work that carries over between clinic days, run `pnpm clinic:replay`. It plays [a day at Harbor and the next morning](services/core/src/test/replay/harbor-day.ts) in separate processes on one simulated clock, twice, and compares the outcomes. A failure prints the journal and the seed. Extend it there; simulation code stays under `src/test/`, which the production build refuses to bundle.
- For an app journey, use [verify-glanis](.agents/skills/verify-glanis/SKILL.md) and its [feature recipes](.agents/skills/verify-glanis/features/README.md) for isolated ports, disposable data and cleanup. See [CI](.github/workflows/ci.yml) for PostgreSQL, restore, app builds and Hermes checks.

Keep implementation details beside the code. When changing a workflow, update the affected tests and verification recipe in the same change.
