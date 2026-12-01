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

Every verification run uses its own three free localhost ports (derived from a hash of `git rev-parse --show-toplevel`) and a disposable PGlite database under `.verify-artifacts/<run-id>/data/node`. Multiple T3 worktrees of Glanis can launch and verify side by side without port or database collisions.

## Launch

Start the launch helper **in the background** (using your harness's background runner — e.g. Claude Code Bash `run_in_background: true`, Antigravity `run_command` with `IsDaemon: true`, or Codex/Pi background shell) from the repository root with an explicit `<run-id>`:

```bash
.agents/skills/verify-glanis/scripts/launch.sh <run-id>
```

Then wait until all services pass readiness checks and `doctor.sh` succeeds (no fixed sleep):

```bash
.agents/skills/verify-glanis/scripts/wait-ready.sh <run-id>
```

- Always pass an explicit `<run-id>` (such as `verify-records-01`) so `wait-ready.sh`, `doctor.sh`, and `cleanup.sh` can address the exact run without collisions.
- Pass `--no-patient` if you only need the Provider Node API and Clinician Workspace (faster when verifying clinician-only flows).
- `launch.sh` stays in the foreground supervising its child processes until stopped — that prevents agent tool runners from reaping child process groups when a command finishes. (Pass `--detach` only when running interactively in a normal terminal.)
- `launch.sh` automatically activates Node 26 via `mise`, picks 3 free TCP ports (`CORE_PORT`, `CLINICIAN_PORT`, `PATIENT_PORT`), starts all three processes from this checkout with `GLANIS_DEV=1` and `DATABASE_URL=pglite://.verify-artifacts/<run-id>/data/node`, polls readiness endpoints until every service is usable, and atomically writes `.verify-artifacts/<run-id>/instance.env`.
- Starting against an empty PGlite directory automatically runs all SQL migrations and seeds two organizations with three development clinicians:
  - **Harbor Family Clinic** (`org-harbor`): `Dr. Amara Okafor` (`physician`, token `dev-okafor`)
  - **Northside Hospital** (`org-northside`): `Dr. Lucas Brandt` (`physician`, token `dev-brandt`), `Ines Moreau` (`nurse`, token `dev-moreau`)

Read ports and PIDs for subsequent commands by sourcing `instance.env`:

```bash
source .verify-artifacts/<run-id>/instance.env
```

## Doctor

Run the read-only doctor check before driving any feature, and again whenever behavior looks unexpected:

```bash
.agents/skills/verify-glanis/scripts/doctor.sh <run-id>
```

`doctor.sh` verifies four things:

1. **Processes are up:** `CORE_PID`, `CLINICIAN_PID`, and (when launched) `PATIENT_PID` are running.
2. **Right build:** `GIT_REV` in `instance.env` matches `git rev-parse HEAD` in this checkout.
3. **Port and checkout ownership:** Each port (`CORE_PORT`, `CLINICIAN_PORT`, `PATIENT_PORT`) is bound by its exact recorded PID, and each PID's working directory (`readlink -f /proc/<pid>/cwd` on Linux, `lsof -a -p <pid> -d cwd` on macOS) is inside this worktree — never another worktree's server.
4. **Auth and proxy are valid:** `/v1/health` returns `{"ok":true}`, `/v1/dev/clinicians` exposes the seeded clinicians, `Authorization: Bearer dev-okafor` and `Bearer dev-brandt` succeed on `/v1/me`, and Clinician Workspace's Vite proxy forwards `/v1/health` to this Core instance.

Never drive an instance that fails `doctor.sh`.

## Drive

### Web UI (Clinician Workspace & Patient App web) via T3 preview tools

1. **Load tools (when deferred in your harness):** Use ToolSearch:
   `select:mcp__t3-code__preview_open,mcp__t3-code__preview_snapshot,mcp__t3-code__preview_act,mcp__t3-code__preview_wait_for,mcp__t3-code__preview_navigate,mcp__t3-code__preview_evaluate,mcp__t3-code__t3_preview_close`
   Add `preview_recording_start`/`preview_recording_stop`, `preview_resize`, and `preview_set_appearance` when a feature requires video, viewport, or dark/light proof.
2. **Open tab(s):**
   - Clinician Workspace: `preview_open` with `target: {kind: "environment-port", port: <CLINICIAN_PORT>, path: "/"}` and `reuseExistingTab: false`. Save the returned `tabId` as `clinicianTabId`.
   - Patient App (web): `preview_open` with `target: {kind: "environment-port", port: <PATIENT_PORT>, path: "/"}` and `reuseExistingTab: false`. Save the returned `tabId` as `patientTabId`.
   Pass the matching `tabId` on every subsequent `preview_*` call.
3. **Act:** Call `preview_snapshot` → find the target element by ARIA role + accessible name in `accessibilityTree` → call `preview_act` with `locator: "aria-ref=<ref>"`.
4. **Wait:** Use `preview_wait_for` with `text`, `locator`, `selector`, or `urlIncludes`. Never use a fixed sleep.
5. **Prove:** Call `preview_snapshot` (without `save`) to read the `accessibilityTree` excerpt, and `preview_snapshot` with `save: true` to write the PNG (note that `save: true` returns only `{url, screenshotPath}`). Copy `screenshotPath` into `.verify-artifacts/<feature>/<run-id>/`, and save the accessibility-tree excerpt next to it as `.aria.txt`.
6. **Close tabs** with `t3_preview_close` during cleanup.

### Provider Node HTTP API via `curl`

Use `curl` to verify API-level side effects (chart state, pseudonymous subjects, audit boundaries, 404 after revocation) alongside UI state:

```bash
curl -sS -w '\nHTTP %{http_code}\n' \
  -H "Authorization: Bearer dev-okafor" \
  "http://127.0.0.1:$CORE_PORT/v1/patients"
```

Always assert both the JSON body and the HTTP status code.

### Patient App on native iOS Simulator / Android Emulator (optional)

When verifying mobile-only behavior (e.g. `expo-secure-store` encrypted wallet storage or native layout):

1. Call `device_list` to discover available simulators/emulators.
2. Call `device_open` with `deviceId` and `hostId`, and note the pinned `agent-device` command it returns.
3. Start Expo targeting that simulator (`--ios` or `--android`) with `EXPO_PUBLIC_GLANIS_NODE_URL` set to a host-reachable address for `$CORE_PORT`.
4. Drive taps and text with `agent-device`, capture proof with `device_screenshot`, and close the device with `device_close` during cleanup.

## Evidence

Store all proof artifacts under:

```text
.verify-artifacts/<feature>/<run-id>/
```

Proof standards:

- **Exercise the real user path**, not internal React setters, `localStorage` mutations, or test-only endpoints.
- **Capture both the action and the resulting state**, not only the final screen (for example: draft saved + signed off, or request pending + granted + opened).
- **Verify side effects alongside visible UI** — confirm persisted state via a page reload and/or read-only `curl` check against `/v1/patients` or `/v1/patients/:subject/chart` (remembering that `GET /v1/patients/:subject/chart` writes a `chart-viewed` audit event).
- **Use mocks only where a production boundary already isolates an external system.** In Glanis Foundation, PGlite and `GLANIS_DEV=1` seeded clinicians are the repo's documented local dev boundaries; do not stub signatures, consent evaluation, or delivery verification.
- **Observe what dev/dry-run modes actually skip:** On the web build of `apps/patient-mobile`, `walletStorage.web.ts` stores the wallet unencrypted in `localStorage` (`Development build — wallet is not encrypted on this platform`). Never claim web proof verifies `expo-secure-store` hardware encryption.

Report evidence to the user as absolute-path Markdown images and links so T3 Code renders them inline:

```markdown
![Clinician chart after sign-off](/abs/path/.verify-artifacts/<feature>/<run-id>/signed-off.png)
```

## Cleanup

Tear down after every run — including failed attempts — so no processes, ports, or preview tabs are stranded:

1. Close every preview tab opened by this run with `t3_preview_close(tabId: ...)`, and any native device with `device_close`.
2. Stop only the PIDs recorded in `instance.env` and remove the disposable PGlite directory:

```bash
.agents/skills/verify-glanis/scripts/cleanup.sh <run-id>
```

3. Verify proof artifacts remain intact under `.verify-artifacts/<feature>/<run-id>/`. `cleanup.sh` removes only `.verify-artifacts/<run-id>/data/` and never kills processes by name (`pkill`/`killall`) or deletes screenshots/transcripts.

## Helpers

All scripts live in `.agents/skills/verify-glanis/scripts/` and are executable:

- **Launch:** `.agents/skills/verify-glanis/scripts/launch.sh [--no-patient] [--detach] <run-id>` — starts isolated Core + Clinician Web (+ Patient Web unless `--no-patient`), waits for readiness, atomically writes `.verify-artifacts/<run-id>/instance.env`, and supervises the child processes until stopped (run in background).
- **Wait ready:** `.agents/skills/verify-glanis/scripts/wait-ready.sh <run-id> [timeout-seconds]` — polls until `instance.env` appears and runs `doctor.sh`.
- **Doctor:** `.agents/skills/verify-glanis/scripts/doctor.sh <run-id|instance.env>` — read-only check of process liveness, git revision match, port/PID/checkout ownership, seeded auth, and Vite proxy.
- **Cleanup:** `.agents/skills/verify-glanis/scripts/cleanup.sh <run-id|instance.env>` — stops recorded server and launcher PIDs and deletes `.verify-artifacts/<run-id>/data/` while keeping all proof artifacts and logs.

## Gotchas

- **aria-refs die** on navigation, on handoff, and on every new `preview_snapshot`. Recipes name elements by ARIA role + accessible name, never by a ref. Re-resolve the ref from a fresh snapshot before each `preview_act`.
- **Invoking `verify-glanis` is the user's request for browser work.** T3 discourages unasked preview use, and this skill is the ask. Drive the preview without asking again.
- **Parallel subagents** that each drive must use `reuseExistingTab: false` and their own `tabId`. Prefer one driver per run.
- **Node >= 26 is required (`mise.toml`).** Non-interactive shells may have an older system Node on `PATH`. `launch.sh` automatically loads `mise env -s bash`; when running `pnpm` manually, prefix with `mise exec --`.
- **Clinician charts do not auto-refetch on focus.** Every `GET /v1/patients/:subject/chart` is an audited `chart-viewed` event (`refetchOnWindowFocus: false`). After Patient App actions (linking, granting, delivering, revoking), click the `Refresh` button in the chart header to see updated status.
- **Opened received records auto-hide after 5 minutes** (`OPENED_TTL_MS`) and clear on row unmount/navigation; re-opening triggers a fresh audited `GET /v1/received/:versionId`.
- **Patient App web wallet persists in `localStorage` (`glanis.wallet.dev`) per origin.** Each unique `PATIENT_PORT` starts clean; if reusing the same port for a second journey, clear `localStorage.removeItem("glanis.wallet.dev")` and reload before linking.
- **Clinician session persists in `sessionStorage` (`glanis.clinician.token`).** Click `Sign out` in the sidebar to switch clinicians cleanly; each sign-in gets a fresh React Query cache.
- **First load of Patient App web compiles the Metro bundle.** `launch.sh` confirms the Expo server answers `/`, and the first browser open may take several seconds to compile and mount React Native Web; wait with `preview_wait_for` (`text: "Link a clinic"` or `text: "Glanis"`), never a fixed sleep.
- **Automatic sensitivity & discovery defaults:** `Pregnancy` entries automatically receive the `Sexual & reproductive health` label at sign-off. By default, discovery hides `Encounter notes` and any record carrying a sensitivity label (`Mental health`, `Sexual & reproductive health`, etc.) from other clinics until the patient toggles them in `Settings`.
- **Date inputs (`<input type="date">`)** in Clinician Workspace expect `YYYY-MM-DD` format (e.g. `1988-04-12`).
