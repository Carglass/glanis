# Clinician workspace: session, tabs and resilience

The Clinician Workspace keeps several patient charts open as tabs, each with its own autosaving draft, behind a persistent patient identity banner. It is keyboard-first (`Ctrl/Cmd+K` command palette, `Ctrl/Cmd+Shift+L` lock), keeps opened PHI only in memory with an expiry, survives a lost connection without losing a note, and locks itself when left idle.

## Sub-features

- `tabs-banner` opens several charts as tabs; the identity banner (name, birth date, subject, custodian, link status) stays visible in every section.
- `route-reload` keeps the open chart, section (`?section=`), category (`?cat=`) and sort (`?sort=`) across reloads. Only enumerations go in the URL: the free-text table filter never does, and unknown values are dropped.
- `palette` (`Ctrl/Cmd+K`) searches patients, switches open charts, jumps to a section, starts a new draft or an access request, locks or signs out.
- `records-virtual` renders the `Record` and `Received records` tables virtualized: a few dozen DOM rows for hundreds of entries.
- `received-ttl` opens a received record into an in-memory store; it is wiped after 5 minutes (checked against the wall clock, also on focus/visibility), on patient switch or tab close, and on lock or sign-out.
- `draft-offline` autosaves drafts to the node; on a lost connection the edit stays in memory, an `offline` banner and a status line offer `Retry now`, saving retries with backoff and on the browser's `online` event, and `Sign off` is refused until the server holds the draft.
- `lock-signout` locks on idle, the `Lock` button or `Ctrl/Cmd+Shift+L`: every PHI view unmounts, the query cache and opened content are cleared and the server session is revoked (`/v1/auth/session` answers `401`). `Unlock as …` re-authenticates; the top-bar `Sign out` (or `Sign in as someone else` on the lock screen) wipes tabs and drafts.
- `lock-offline` a lock or sign-out whose logout cannot reach the node records the owed logout (`localStorage` `glanis.pendingLogout` = the session id, never a credential); a reload revokes that session before showing anything, but leaves a session begun since (another tab, an OIDC callback) alone. Drafts kept through a lock send nothing until the same clinician unlocks.
- `cross-tab` every request carries `x-glanis-session`; a lock or sign-out in one tab locks the others at once, and a sign-in in another tab makes the rest check their session (a replaced one locks with `Your session ended`).

## How to get to it (user POV)

- Sidebar navigation `Patients`: each patient link opens a chart and adds it to the top-bar navigation `Open charts` (one link per chart, each with a `Close <name>` button).
- Top bar: `Commands` (`Ctrl/Cmd+K`), `Lock` (`Ctrl/Cmd+Shift+L`) and `Sign out`.
- Chart section tabs `Record` (with `Filter`, `Category` and `Sort`), `Notes` (the draft composer), `Shared with us` (`Open` and `Hide` on received records) and `Access & link`.
- Lock screen: `Unlock as <name>` and `Sign in as someone else`.

## Driving it with the T3 preview and curl

Preconditions: `scripts/doctor.sh <run-id>` passes; `clinicianTabId` is open on `$CLINICIAN_PORT`. Data: at least two patients at one clinic, and for `records-virtual`/`received-ttl` a few hundred signed-off records plus a delivered grant. Seed them through the API (bearer `dev-okafor`/`dev-brandt` for the clinics; a patient wallet such as `openMemoryWallet` from `services/core/src/testing.ts` to link, approve and deliver), or reuse the grant from [Cross-clinic discovery and consent grant](./cross-clinic-discovery-and-consent-grant.md). Signed-off records seed in a loop: `POST /v1/patients/$SUBJECT/drafts` with `{"category":"vitals","content":{"title":"BP reading $i"}}` returns the draft `id`, then `POST /v1/drafts/$ID/sign-off`.

- **Tabs and banner.** Open two patients from the sidebar (or the palette). Navigation `"Open charts"` holds one link per chart plus a `Close <name>` button; `preview_evaluate` `[...document.querySelectorAll('.tabstrip li')].map(l => l.innerText)` lists both (each ending in the `×` close glyph); `.identity-banner` shows the active patient's name, `Born …`, subject and custodian.
- **Virtualized table.** On a chart with hundreds of records, `preview_evaluate` `({ dom: document.querySelectorAll('.data-table tbody tr:not(.spacer)').length, total: document.querySelector('.data-table table').getAttribute('aria-rowcount') })` — `dom` stays around 15–25 while `total` is the record count + 1.
- **URL state.** On the `Record` tab, `select` a `Category` and `Sort` `Oldest first`; the URL gains `?cat=…&sort=oldest` (`Newest first` is the default and removes `sort`). Type in `Filter`: the URL does not change. Reload: the same view comes back.
- **Palette.** `press` `k` with `modifiers: ["Control"]` (`Meta` on macOS), `type` into `[cmdk-input]`, `press` `Enter`.
- **Received-record expiry.** As the receiving clinician, `Shared with us` → `Open` on one row; `Hidden at <time>` appears. Switch to another patient and back: the row shows `Not opened`. Open again and wait 5 minutes: it returns to `Not opened` without interaction.
- **Offline draft.** In `Notes`, type a title and details; wait for `Saved`. Simulate a lost connection (the client calls the current `window.fetch` per request): `preview_evaluate` `window.__realFetch = window.fetch; window.fetch = () => Promise.reject(new TypeError("Failed to fetch")); window.dispatchEvent(new Event("offline"))`. Edit again: `preview_wait_for` `text: "not saved yet"` (the `alert` banner) — the tab shows an unsaved dot (image `Unsaved changes`), the status line says `Not saved — connection lost. Retrying at …`. `Sign off` shows `Sign-off needs the server`. Restore with `window.fetch = window.__realFetch` and either `click` `role=alert >> role=button[name="Retry now"]` (the status line has a second `Retry now`) or dispatch `new Event("online")`; `preview_wait_for` `text: "Saved "`; `curl …/chart` shows one draft with the latest text.
- **Lock.** `press` `L` with `["Control","Shift"]`; `preview_wait_for` `text: "Workspace locked"`; no patient text is in `document.body.innerText`; `(await fetch('/v1/auth/session')).status` is `401`. The lock screen offers only `Unlock as <name>` and `Sign in as someone else`. `click` `Unlock as …` to return to the same chart. The top-bar button's accessible name includes its shortcut (`Lock Ctrl+⇧L`, `Lock ⌘⇧L` on macOS): match it with `role=button[name=/^Lock/]`.
- **Idle lock.** Build or serve a workspace with a short idle limit, e.g. a second Vite server: `VITE_GLANIS_IDLE_LOCK_SECONDS=20 GLANIS_NODE_URL=http://127.0.0.1:$CORE_PORT mise exec -- ./node_modules/.bin/vite --host 127.0.0.1 --port <free port> --strictPort --bypass-lock` from `apps/clinician-web`, backgrounded. `--bypass-lock` is required: Vite refuses a second dev server for the same project while `launch.sh`'s instance runs. `cleanup.sh` does not know this server, and under `mise exec` the backgrounded PID is a wrapper: stop the PID that `ss -ltnp` (or `lsof -iTCP:<port> -sTCP:LISTEN`) shows on the port, after checking its cwd is this checkout's `apps/clinician-web`. Sign in there, open a chart, do nothing for the limit: `preview_wait_for` `text: "Locked after"` (`timeoutMs` above the limit; the text reads `Locked after 20 seconds without activity.`).
- **Offline lock.** Simulate the lost connection as above, lock, then `(XMLHttpRequest)` `GET /v1/auth/session` still answers `200` (the logout is owed). Reload: the sign-in page shows, `/v1/auth/session` answers `401`, `localStorage.length` is `0`.
- **Cross-tab.** Open a second preview tab on the same port. Lock in one: the other shows `Workspace locked` with `Your session ended. Sign in again to continue.` Sign in as another clinician in one: the other locks too.
- **Sign-out.** `click` `Sign out` (with unsaved drafts the browser first asks `… will be lost if you sign out now. Sign out anyway?`): back to `Clinician sign-in`, the URL is `/`, the session probe answers `401`, and signing in again shows no tabs.

## Gotchas

- Changing category, sort or section navigates (URL update), which invalidates aria-refs: prefer CSS `selector`s such as `.table-toolbar select` for consecutive acts.
- Chart views are audited reads; switching tabs refetches a chart older than a few seconds.
- The idle limit defaults to 10 minutes (`VITE_GLANIS_IDLE_LOCK_SECONDS`, capped one minute below the node's idle timeout but never below 30 seconds; the node's session idle timeout defaults to 30 minutes, `GLANIS_SESSION_IDLE_MINUTES`). Preview automation counts as activity only when it sends pointer, keyboard, wheel or touch events, and the deadline is checked every 5 seconds, so a lock can land a few seconds late.
- A lock caused by another tab or an expired session does not revoke again and reads `Your session ended. Sign in again to continue.`; only idle and manual locks read `Locked after …` / `You locked the workspace.`
