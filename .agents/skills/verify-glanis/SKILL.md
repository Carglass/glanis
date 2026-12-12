---
name: verify-glanis
description: "How to launch, run and verify Glanis (Provider Node HTTP API, Clinician Workspace web UI, and Patient App Expo web/mobile) in an isolated checkout instance using T3 preview tools, curl, and T3 device tools, with feature verification recipes and proof standards."
---

# Verify Glanis

Scripted workflow to launch an isolated Glanis stack from this checkout, verify its health, drive real user journeys across the **Clinician Workspace** (`apps/clinician-web`), **Patient App** (`apps/patient-mobile`, web build or simulator/emulator), and **Provider Node API** (`services/core`), capture proof artifacts, and tear down cleanly without disturbing other T3 worktrees.

Read [`features/README.md`](features/README.md) before driving a feature, then follow the matching feature file as the recipe.

## Surfaces

| Surface | Package | Default dev port | Verification harness |
| --- | --- | --- | --- |
| **Clinician Workspace** (primary UI) | `apps/clinician-web` (React + Vite) | Dynamic (checkout-derived) | T3 preview tools (`preview_*`) |
| **Patient App** (companion UI) | `apps/patient-mobile` (Expo / React Native) | Dynamic (Expo web) or native simulator | T3 preview tools (web) or T3 device tools (`device_*` + `agent-device`) |
| **Provider Node API** | `services/core` (Hono + PGlite) | Dynamic (checkout-derived) | `curl -sS -w '\n%{http_code}\n'` (side-effect & API verification) |

Every verification run uses three free ports starting from a hash of the canonical checkout path (`pwd -P`) — serialized by a per-checkout launch lock so concurrent runs never pick identical ports — and a disposable PGlite database under `.verify-artifacts/<run-id>/data/node`. Multiple T3 worktrees of Glanis can launch and verify side by side without port or database collisions.

## Launch

A fresh checkout or worktree has no `node_modules`; `launch.sh` refuses to start until you run `mise exec -- pnpm install --frozen-lockfile` once from the repository root.

Start the launch helper **in the background** from the repository root with an explicit `<run-id>` (must match `^[A-Za-z0-9._-]+$`, must not start with `.` or contain `..`, and must not collide with a feature filename):

```bash
.agents/skills/verify-glanis/scripts/launch.sh <run-id>
```

How to background it by T3 Code provider:

- **Claude Code:** Bash tool with `run_in_background: true` (omit `timeout` to keep the 30-minute default, or pass a larger value such as `3600000` ms for long multi-feature runs).
- **Antigravity:** `run_command` with `IsDaemon: true` and `WaitMsBeforeAsync: 5000`.
- **Codex / Pi:** run in a persistent background shell session; if your shell runner kills backgrounded jobs on exit, use a detached fallback: `test ! -L .verify-artifacts && mkdir -p .verify-artifacts && nohup .agents/skills/verify-glanis/scripts/launch.sh --detach <run-id> </dev/null >.verify-artifacts/<run-id>.launcher.log 2>&1 &` (on Linux, prefix `nohup` with `setsid`).

Then wait until all services pass readiness checks and `doctor.sh` succeeds (no fixed sleep; default timeout 150s, fails fast if launch crashes; if your foreground shell tool defaults to a 120s timeout, pass `timeout >= 180000` ms):

```bash
.agents/skills/verify-glanis/scripts/wait-ready.sh <run-id>
```

- Pass `--no-patient` to `launch.sh` if you only need the Provider Node API and Clinician Workspace.
- `launch.sh` activates Node 26 via `mise` (searching `PATH`, `~/.local/bin/mise`, and `/opt/homebrew/bin/mise`), claims `.verify-artifacts/<run-id>/` atomically, records the git revision and uncommitted source digest before spawning, starts all services with `GLANIS_DEV=1`, a unique `GLANIS_NODE_ID=verify-<run-id>`, and an absolute `DATABASE_URL=pglite://<repo-root>/.verify-artifacts/<run-id>/data/node`, unsets `VITE_GLANIS_NODE_URL` so the Vite `/v1` proxy cannot be bypassed, writes PIDs incrementally into `instance.env`, and writes `.verify-artifacts/<run-id>/ready` atomically once every service answers.
- Starting against an empty PGlite directory runs all SQL migrations and seeds two organizations with five development staff accounts:
  - **Harbor Family Clinic** (`org-harbor`): `Dr. Amara Okafor` (`physician`, account `clin-okafor`, bearer token `dev-okafor` for curl)
  - **Northside Hospital** (`org-northside`), which has every staff role for the clinic day: `Dr. Lucas Brandt` (`physician`, `clin-brandt` / `dev-brandt`), `Ines Moreau` (`nurse`, `clin-moreau` / `dev-moreau`), `Sam Patel` (`receptionist`, `clin-desk` / `dev-desk`), `Alex Chen` (`admin`, `clin-admin` / `dev-admin`)
- Each role lands somewhere different after sign-in: physicians on the patient home, nurses on `Unsigned encounters` (`/clinic/tracker`), receptionists on `Schedule` (`/schedule`), and admins on `Practice` (`/practice`).

Read ports, node ID, and PIDs for subsequent commands by sourcing `instance.env`:

```bash
source .verify-artifacts/<run-id>/instance.env
```

## Doctor

Run the read-only doctor check before driving any feature, and again whenever behavior looks unexpected:

```bash
.agents/skills/verify-glanis/scripts/doctor.sh <run-id>
```

Requires `curl`, `git`, and either `ss` (Linux) or `lsof` (macOS). `doctor.sh` verifies four things:

1. **Processes are up:** `CORE_PID`, `CLINICIAN_PID`, and (when launched) `PATIENT_PID` are running.
2. **Right build:** `GIT_REV` matches `git rev-parse HEAD` **and** `GIT_WORKTREE_DIGEST` matches the current uncommitted diff/untracked state under `apps/`, `packages/`, and `services/`. Because `services/core` runs without watch mode, relaunch after editing backend or shared package code.
3. **Port and checkout ownership:** Each port (`CORE_PORT`, `CLINICIAN_PORT`, `PATIENT_PORT`) is bound by its exact recorded PID, and each PID's working directory (`readlink -f /proc/<pid>/cwd` on Linux, `lsof -a -p <pid> -d cwd` on macOS) is inside this canonical worktree — never another worktree's server.
4. **Auth and proxy identity are valid:** `/v1/health` returns `{"ok":true}`, `/v1/directory` returns `nodeId=verify-<run-id>`, `/v1/dev/clinicians` exposes all five seeded staff accounts (ids only, no tokens), every seeded bearer token (`dev-okafor`, `dev-brandt`, `dev-desk`, `dev-admin`, `dev-moreau`) authenticates on `/v1/me` with the expected name and role, the clinic-day surfaces answer for the role that owns them (scheduling settings, staff and note templates for the admin, the desk calendar for the receptionist, `Unsigned encounters` for the nurse and physician, and `403` for the receptionist on staff administration), Clinician Workspace's Vite proxy forwards `/v1/directory` to this exact `nodeId` and `/v1/auth/providers` offers development sign-in, and the Patient web server serves Glanis HTML.

Doctor verifies server/HTTP readiness. Confirm browser bundle mount and cross-origin Core reachability when opening the UI via `preview_wait_for`. Never drive an instance that fails `doctor.sh`.

## Drive

### Web UI (Clinician Workspace & Patient App web) via T3 preview tools

1. **Load tools (when deferred in your harness):**
   - In **Claude Code**, load via ToolSearch: `select:mcp__t3-code__preview_status,mcp__t3-code__preview_open,mcp__t3-code__preview_snapshot,mcp__t3-code__preview_act,mcp__t3-code__preview_wait_for,mcp__t3-code__preview_navigate,mcp__t3-code__preview_evaluate,mcp__t3-code__t3_preview_close`.
   - In **Antigravity, Codex, and Pi**, call the `t3-code` MCP preview tools directly (or load them through your provider's tool lookup if deferred).
   - Add `preview_recording_start`/`preview_recording_stop`, `preview_resize`, and `preview_set_appearance` when a feature needs video, viewport, or theme proof.
2. **Check browser state first:** Call `preview_status`, then open dedicated tab(s) with `reuseExistingTab: false`:
   - Clinician Workspace: `preview_open` with `target: {kind: "environment-port", port: <CLINICIAN_PORT>, path: "/"}` and `reuseExistingTab: false`. Save the returned `tabId` as `clinicianTabId`.
   - Patient App (web): `preview_open` with `target: {kind: "environment-port", port: <PATIENT_PORT>, path: "/"}` and `reuseExistingTab: false`. Save the returned `tabId` as `patientTabId`.
   Pass the matching `tabId` on every subsequent `preview_*` call.
3. **Act:** Call `preview_snapshot` → find the target element by ARIA role + accessible name in `accessibilityTree` → call `preview_act` with `locator: "aria-ref=<ref>"`. A Playwright role locator also works directly and survives re-renders, which saves a snapshot per step:
   - `locator: 'role=button[name="Sign off"]'`. Names match **exactly**: `role=tab[name="Record"]` does not match a tab whose name is `Record1` because it carries a count badge. Use a regex prefix such as `role=tab[name=/^Record/]`. An `exact=true` option is rejected as an invalid locator.
   - Narrow an ambiguous name with `>>`: `role=alert >> role=button[name="Retry now"]`, `role=group[name="Sensitivity labels"] >> role=checkbox[name="Mental health"]`, `role=row[name=/Allergies and intolerances/i] >> role=button[name="Open"]`.
   - Date inputs have no textbox role: use `locator: 'internal:label="Date of birth"'` with `clear: true` (see Gotchas).
4. **Wait:** Use `preview_wait_for` with `text`, `locator`, `selector`, or `urlIncludes` that **only matches after the intended state change**. Never wait on text that is already present on screen, and never use a fixed sleep.
5. **Prove:** Call `preview_snapshot` (without `save`) to capture the `accessibilityTree` excerpt, and `preview_snapshot` with `save: true` to write the PNG (note that `save: true` returns only `{url, screenshotPath}`). Copy `screenshotPath` into `.verify-artifacts/<feature>/<run-id>/`, and save the accessibility-tree excerpt next to it as `.aria.txt`.
6. **Close tabs** with `t3_preview_close` during cleanup.

### Provider Node HTTP API via `curl`

Use `curl` to verify API-level side effects (chart state, pseudonymous subjects, metadata-only received listings, 404 after revocation) alongside UI state:

```bash
curl -sS -w '\nHTTP %{http_code}\n' \
  -H "Authorization: Bearer dev-okafor" \
  "http://127.0.0.1:$CORE_PORT/v1/patients"
```

Always assert both the JSON body and the HTTP status code.

### Patient App on native iOS Simulator / Android Emulator (optional)

When verifying mobile-only behavior (such as the SQLCipher wallet database keyed from biometric-protected `expo-secure-store`, or native navigation), launch Core + Clinician Web with `launch.sh --no-patient <run-id>`, then run Expo for the simulator separately:

1. Call `device_list` to discover available simulators/emulators.
2. Call `device_open` with `deviceId` and `hostId`, and note the pinned `agent-device` command it returns.
3. Start Expo targeting that simulator from `apps/patient-mobile` in a background runner with `EXPO_PUBLIC_GLANIS_NODE_URL="http://localhost:$CORE_PORT"` (use `http://10.0.2.2:$CORE_PORT` on Android Emulator), e.g. `mise exec -- ./node_modules/.bin/expo start --ios --port <FREE_PORT>` (or `--android`). Record that PID separately — `cleanup.sh` only manages PIDs recorded by `launch.sh`.
4. Reset app storage on the simulator for a clean wallet baseline, drive taps and text with `agent-device`, capture proof with `device_screenshot`, and stop your native Expo process plus call `device_close` during cleanup.

## Evidence

Store all proof artifacts under:

```text
.verify-artifacts/<feature>/<run-id>/
```

Proof standards:

- **Exercise the real user path**, not internal React setters, `localStorage` mutations (except clearing stale test state before starting a fresh journey), or test-only endpoints.
- **Capture both the action and the resulting state**, not only the final screen (for example: draft saved + signed off, or approval warnings + opened received record).
- **Verify side effects alongside visible UI** — confirm persisted state via a page reload and/or read-only `curl` check against `/v1/patients` or `/v1/patients/:subject/chart` (remembering that `GET /v1/patients/:subject/chart` writes a `chart-viewed` audit event, and `GET /v1/received/:versionId` marks a record as accessed/opened).
- **Use mocks only where a production boundary already isolates an external system.** In Glanis Foundation, PGlite and `GLANIS_DEV=1` seeded clinicians are the repo's documented local dev boundaries; do not stub signatures, consent evaluation, or delivery verification.
- **Observe what dev/dry-run modes actually skip:** On the web build of `apps/patient-mobile`, `walletStorage.web.ts` stores the wallet unencrypted in `localStorage` (`Development build — wallet is not encrypted on this platform`). Never claim web proof verifies native SQLCipher custody or `expo-secure-store` hardware-backed keys.

Report evidence to the user as absolute-path Markdown images and links so T3 Code renders them inline:

```markdown
![Clinician chart after sign-off](/abs/path/.verify-artifacts/<feature>/<run-id>/signed-off.png)
```

## Cleanup

Tear down after every run — including failed or interrupted startups — so no processes, ports, or preview tabs are stranded:

1. Close every preview tab opened by this run with `t3_preview_close(tabId: ...)`, and any native device with `device_close`.
2. Stop only the verified checkout PIDs recorded in `instance.env` and remove the disposable PGlite directory:

```bash
.agents/skills/verify-glanis/scripts/cleanup.sh <run-id>
```

3. Confirm proof artifacts remain intact under `.verify-artifacts/<feature>/<run-id>/`. `cleanup.sh` rejects symlinked run paths, verifies each PID's start-time token and checkout working directory before signaling, confirms shutdown before deleting `.verify-artifacts/<run-id>/data/` or writing the `stopped` sentinel, and never kills processes by name or deletes screenshots/transcripts.

## Helpers

All runnable scripts live in `.agents/skills/verify-glanis/scripts/` and are executable (they share internal helpers in `_lib.sh`):

- **Launch:** `.agents/skills/verify-glanis/scripts/launch.sh [--no-patient] [--detach] <run-id>` — atomically claims `.verify-artifacts/<run-id>/`, allocates checkout-isolated free ports under a lock, starts Core + Clinician Web (+ Patient Web unless `--no-patient`), writes PIDs and start-time tokens incrementally into `instance.env`, writes `ready` once healthy, and supervises children until stopped.
- **Wait ready:** `.agents/skills/verify-glanis/scripts/wait-ready.sh <run-id> [timeout-seconds]` — polls for `ready` (default 150s, failing fast on `launch.failed` or launcher exit) and runs `doctor.sh`.
- **Doctor:** `.agents/skills/verify-glanis/scripts/doctor.sh <run-id|path/to/instance.env>` — read-only check of process liveness, start-time identity, git HEAD + worktree/untracked content digest, PID/port/checkout ownership, seeded auth for all five staff accounts, clinic-day role probes, and Vite proxy `nodeId` match.
- **Cleanup:** `.agents/skills/verify-glanis/scripts/cleanup.sh <run-id|path/to/instance.env>` — verifies start-time identity and checkout ownership of recorded PIDs, confirms launcher + servers exit before writing the `stopped` sentinel and removing `.verify-artifacts/<run-id>/data/`, and preserves proof artifacts and logs.

## Gotchas

- **aria-refs die** on navigation, on handoff, and on every new `preview_snapshot`. Recipes name elements by ARIA role + accessible name, never by a ref. Re-resolve the ref from a fresh snapshot before each `preview_act`.
- **Invoking `verify-glanis` is the user's request for browser work.** T3 discourages unasked preview use, and this skill is the ask. Drive the preview without asking again.
- **Parallel subagents** that each drive must use `reuseExistingTab: false` and their own `tabId`. Prefer one driver per run.
- **Node >= 26 is required (`mise.toml`).** Non-interactive shells may have an older system Node on `PATH`. `launch.sh` automatically loads `mise env -s bash` (run `mise trust` if a fresh worktree rejects `mise.toml`).
- **Consecutive runs in the same checkout reuse the same deterministic `PATIENT_PORT`.** `apps/patient-mobile` web stores the wallet in origin-scoped `localStorage` under `glanis.wallet.dev.v3`, so a new run on the same port can inherit an older run's wallet. The app unlocks and writes that key on its very first load, so a non-null key does **not** mean a stale wallet. Before any fresh Patient App journey, always reset: if the header shows button `"Lock wallet"`, `click` it and wait for `Wallet locked` first so no new sync pass starts, then `preview_evaluate` `localStorage.removeItem("glanis.wallet.dev.v3"); localStorage.removeItem("glanis.wallet.dev")`, then navigate the tab back to `/`. A sync pass that started before the lock can still finish and write the key again, so confirm the reset: `preview_wait_for` `text: "Set up your recovery code"`. If the tab bar shows instead, repeat the reset. After recovery setup, `Settings` must show no clinic card (no `Link generation` text); otherwise old data survived, so repeat the reset.
- **Clinician charts do not auto-refetch on focus.** Every `GET /v1/patients/:subject/chart` is an audited `chart-viewed` event (`refetchOnWindowFocus: false`). After Patient App actions (linking, granting, delivering, revoking), click `Refresh` in the chart header — `Refresh` updates both the chart and the sidebar patient list.
- **Opened received records auto-hide after 5 minutes** (`OPENED_TTL_MS`) and clear on row unmount/navigation; re-opening triggers a fresh audited `GET /v1/received/:versionId`.
- **Clinician session is an `HttpOnly` cookie set by the node** (`POST /v1/auth/dev-login` on development nodes); the page never sees a token. It survives reloads, is shared by every `localhost` port, and is revoked server-side by `Sign out` and `Lock`. Each sign-in gets a fresh React Query cache. Use bearer tokens (`dev-okafor`, …) only for `curl`.
- **First load of Patient App web compiles the Metro bundle.** `launch.sh` confirms Expo answers `/`, and the first browser open compiles the bundle on demand; wait for `text: "Glanis"` (allow up to 30s), reset the wallet as above, then wait for `text: "Set up your recovery code"`. A wallet without a recovery code shows only that card, with **no tab bar**: click `Generate recovery code`, wait for `Save this recovery code now`, click `I saved my recovery code`, then wait for `selector: '[role="tablist"]'` and `text: "Link a clinic"`. Never use a fixed sleep.
- **Discovery works per category, not per individual record:** a category is discoverable by default only if `discoverableByDefault` is true (`Encounter notes` is false) **and** the patient holds at least one record in that category with no sensitivity labels (`Pregnancy` records automatically receive `sexual-reproductive-health` at sign-off). Patients can override visibility per clinic in `Settings`.
- **Dev server network binding:** `services/core` listens on all interfaces (`serve({ port })`) with `GLANIS_DEV=1` and `CORS *` (without credentials; cookie sessions only work same-origin through the Vite proxy or from `GLANIS_WEB_ORIGINS`) so local web/mobile dev clients work; run verification only on trusted local/dev networks.
- **Date inputs (`<input type="date">`)** in Clinician Workspace take `YYYY-MM-DD` (e.g. `1988-04-12`) only through `preview_act` `type` with `clear: true` (a fill). Typing the same text without `clear` sends keystrokes into the locale's date segments and stores garbage such as `80412-12-08`. Confirm with `preview_evaluate` `document.querySelector('input[type=date]').value`. Rendered birth dates (`Born ...`) follow the browser's locale.
- **Chart section tabs carry count badges** once they hold items (`Record1`, `Shared with us2`, Patient App `Requests1`), so match them by prefix. Section content renders only in the selected tab: click `Record`, `Visits`, `Notes`, `Shared with us` or `Access & link` before acting on or waiting for anything inside it. Switching between open charts reopens the chart on `Record`.
- **The Patient App wallet locks itself** (`Wallet locked`) when its page is hidden and on the header `Lock` button (accessible name `Lock wallet`). Click `Unlock wallet` to continue (on web there is no biometric prompt). A background preview tab did not trigger the lock in practice.
