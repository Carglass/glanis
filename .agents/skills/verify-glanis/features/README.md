# Glanis verification map

This directory is the maintained source for verifying the user-facing behavior of Glanis. Read this index before driving the app, then follow the matching feature file as the recipe.

## Baseline preconditions

- Launch an isolated stack in the background with `.agents/skills/verify-glanis/scripts/launch.sh <run-id>` (see `SKILL.md` for provider-specific backgrounding), then wait for readiness with `.agents/skills/verify-glanis/scripts/wait-ready.sh <run-id>`. Ports (`CORE_PORT`, `CLINICIAN_PORT`, `PATIENT_PORT`) are in `.verify-artifacts/<run-id>/instance.env`. The node seeds Harbor Family Clinic (`clin-okafor`, bearer `dev-okafor`) and Northside Hospital (physician `clin-brandt`/`dev-brandt`, nurse `clin-moreau`/`dev-moreau`, receptionist `clin-desk`/`dev-desk`, admin `clin-admin`/`dev-admin`); Harbor also has nurse `clin-harbor-nurse`/`dev-harbor-nurse`, receptionist `clin-harbor-desk`/`dev-harbor-desk` and admin `clin-harbor-admin`/`dev-harbor-admin`.
- Confirm `.agents/skills/verify-glanis/scripts/doctor.sh <run-id>` passes (already run by `wait-ready.sh`): it proves the stack belongs to this checkout and build.
- Call `preview_status`, and load T3 preview tools via ToolSearch if your harness defers them (see `SKILL.md` Drive section).
- Never drive an instance that was not started by this verification run. Other T3 worktrees may be running their own Glanis stacks.

## Driving conventions

- Start every recipe from its stated preconditions (when chaining the features in the order listed below in a single run, each recipe's preconditions and steps connect cleanly without hidden setup; `Clinician workspace session, tabs and resilience` and `Patient wallet custody and recovery` can run at any point after their stated preconditions). The clinic-day features form a second chain at Northside Hospital with patient `Noor Haddad`, in the order listed below; it can run on its own or after the first chain, as long as the Patient App wallet is reset before linking Northside.
- Drive Clinician Workspace (`$CLINICIAN_PORT`) and Patient App web (`$PATIENT_PORT`) in separate T3 preview tabs opened with `reuseExistingTab: false`. Keep `clinicianTabId` and `patientTabId` separate and pass the right `tabId` on every call.
- Before a fresh Patient App journey, reset the wallet: if the header shows button `"Lock wallet"`, `click` it and wait for `Wallet locked` first so no new sync pass starts, then `preview_evaluate` `localStorage.removeItem("glanis.wallet.dev.v3"); localStorage.removeItem("glanis.wallet.dev")` and navigate back to `/`, then wait for `Set up your recovery code` (if the tab bar shows instead, a sync pass in flight wrote the key back: repeat the reset; after setup, `Settings` must show no `Link generation` text) (consecutive runs in the same checkout reuse the same deterministic `PATIENT_PORT`, and the key is written on first load, so its presence alone proves nothing). Then complete recovery-code setup (`Generate recovery code` → `I saved my recovery code`) before the tab bar appears.
- Recipes name UI elements by ARIA role + accessible name. Before every `preview_act`, either take a fresh `preview_snapshot` and resolve the `aria-ref` for that role + name (refs from earlier snapshots are dead), or pass a Playwright role locator such as `role=button[name="Sign off"]` (exact name; use `/^Record/` for tabs with count badges; see `SKILL.md` Drive).
- Wait with `preview_wait_for` on text or selectors that only appear **after** the action completes — never on persistent labels, and never use a fixed sleep.
- Click `Refresh` in the Clinician Workspace chart header after Patient App actions (linking, granting, delivering, revoking); chart views are audited and do not refetch on focus.
- Treat every quoted label, token, category name, and URL as literal (noting that locale-formatted dates vary by browser locale).
- Keep proof artifacts in `.verify-artifacts/<feature>/<run-id>/`; never delete them during cleanup.

## Proof and skip reporting

- Capture both the user action and the resulting state, not only the final screen.
- UI proof is a `preview_snapshot` (without `save`) for the `accessibilityTree` excerpt saved as `.aria.txt`, plus `preview_snapshot` with `save: true` (screenshot copied into `.verify-artifacts/<feature>/<run-id>/`), with Glanis identity and organization/patient context visible.
- API side-effect proof includes the `curl` command, response body, and HTTP status code (e.g. `GET /v1/patients` or `GET /v1/received/:versionId` returning 404 after revocation).
- Mutation proof includes a second read-only view (page reload, cross-tab view, or API read) confirming persistence.
- Record the feature ID and entry point used with every artifact.
- Report any unreachable path with the attempted action and the unmet precondition. Do not claim a skipped entry point is verified through another path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order:

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with <harness>` starts with `Preconditions:` and uses labeled bullets. Each bullet pairs a user action with the exact tool call or command and the observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [Clinician sign-in and patient registration](./clinician-sign-in-and-patient-registration.md) covers seeded clinician (cookie session) sign-in, the no-token-in-the-page check, patient registration, reload persistence, and per-organization isolation.
- [Clinician workspace session, tabs and resilience](./clinician-workspace-session-and-tabs.md) covers multi-patient tabs, the identity banner, the Cmd/Ctrl+K palette, virtualized records tables, opened-content expiry, offline draft autosave, idle lock and sign-out.
- [Clinical records and sign-off](./clinical-records-and-sign-off.md) covers composing drafts across categories (allergies, medications, sensitive conditions, encounter notes, and pregnancy), manual and automatic sensitivity labels, signing off into the immutable chart record, and persistence verification.
- [Patient app linking and sync](./patient-app-linking-and-sync.md) covers issuing a one-time link code from `Sharing`, setting up the recovery code and linking a clinic in the Patient App on a clean wallet, syncing signed-off records to `Records`, and verifying link status in the chart header and on `Patients` in Clinician Workspace.
- [Cross-clinic discovery and consent grant](./cross-clinic-discovery-and-consent-grant.md) covers linking a second clinic, verifying default discovery filtering (hiding sensitive conditions, encounter notes, and pregnancy), requesting access with confirmation status, reviewing pregnancy safety warnings and approving a grant in the Patient App, and opening delivered records at the receiving clinic.
- [Grant revocation and audit trail](./grant-revocation-and-audit-trail.md) covers revoking an active grant from `Sharing`, verifying sealed vs. deleted retention semantics, confirming access refusal (UI + API 404) at the clinic, and checking the patient's `Activity` log and signed audit checkpoint.
- [Patient wallet custody and recovery](./patient-wallet-custody-and-recovery.md) covers locking and unlocking the Patient App wallet, exporting an encrypted backup, rotating the recovery code, restoring from a backup file, and re-linking a clinic with a clinician-issued re-link code.

### Clinic day (Northside Hospital)

- [Practice and scheduling setup](./practice-and-scheduling-setup.md) covers the admin landing, clinic settings (App check-in window, cancel cutoff, check-in code), appointment types, weekly provider blocks, visit note templates, staff accounts, the de-identified audit export, and admin/desk role boundaries.
- [Front desk registration and calendar](./front-desk-registration-and-calendar.md) covers registration with MRN, phone and email, duplicate detection, search by any identifier, the registration-only patient view, booking, rescheduling, cancelling, walk-ins, the daily check-in code, status history, link codes, and reason-for-visit redaction from the desk.
- [Patient App visits](./patient-app-visits.md) covers the `Visits` tab: desk bookings, booking, rescheduling and cancelling from the app, and App check-in with server-side code enforcement and the check-in window.
- [Encounter rooming, documentation and signing](./encounter-rooming-documentation-and-signing.md) covers today's patient list, nurse rooming with BMI and the incomplete-vitals confirm, template-seeded notes, coded diagnoses, orders, review, physician-only signing, and publication to the chart and wallet.
- [Signed visit amendments](./signed-visit-amendments.md) covers addenda from the chart `Visits` section, signed corrections, entered-in-error, wrong-patient retraction with wallet removal on sync, and the `404` on a retracted encounter.
- [Structured clinical record](./structured-clinical-record.md) covers the clinic's terminology region and unit system, US-unit vitals stored as metric, coded allergies, diagnoses, medication starts and lab orders, per-item label suggestions, the chart `Summary`, flagged results, `Show history`, clinical date validation, the Patient App's `Units` setting and holding results for physician review (`Release now`). Run it last in the chain or restore metric units and immediate result release.
