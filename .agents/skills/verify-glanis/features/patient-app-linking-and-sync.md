# Patient app linking and sync

Patient app linking and sync let a clinician issue a one-time link code for a registered patient, let the patient link their app to that clinic with a fresh per-clinic key, and sync signed-off records and audit events to the patient's wallet.

## Sub-features

- `unverified-status` stops a feed page when an issuer’s withdrawal fails signature verification.
- `link-code-issue` generates a one-time link code with expiry in the `Patient app` card of the chart's `Access & link` section.
- `link-recovery-setup` makes a new wallet set up its recovery code (`Set up your recovery code`) before the Patient App shows its tab bar.
- `intake-card` (`Settings` › `New clinic?`) turns the details a patient types (name, birth date, optional phone and email) into a one-line `Intake card` (`glanis-intake-1.…`) for a new clinic's front desk. Nothing is sent or stored, and the card names no other clinic; the desk side is in [Front desk registration and calendar](./front-desk-registration-and-calendar.md).
- `link-redeem` links the clinic in the Patient App `Settings` tab using the code and node URL.
- `link-sync-records` pulls and cryptographically verifies signed-off records into the Patient App `Records` tab.
- `link-status-reflect` updates both the Clinician Workspace identity banner (`Patient app linked`) and the sidebar patient row (`app linked`) after clicking `Refresh`.

## How to get to it (user POV)

- In the Clinician Workspace chart for an unlinked patient, choose the `Access & link` section tab, then `Issue link code` in the `Patient app` card.
- Open the Patient App. A new wallet first shows `Set up your recovery code`: choose `Generate recovery code`, save the code, then `I saved my recovery code`. The app then opens on `Settings` when no clinics are linked (or choose the `Settings` tab); enter the code into `Link code`, verify `Clinic server address`, and choose `Link`.
- Choose the `Records` tab (and `Sync` in the header if needed) to view synced clinical records, and `Activity` to see the audit trail.

## Driving it with the T3 preview

Preconditions:

- `scripts/doctor.sh <run-id>` passes with all three services (`core`, `clinician-web`, `patient-mobile`) running.
- `clinicianTabId` is open on `Maya Lindqvist`'s chart at `Harbor Family Clinic` with the 5 signed-off records from [Clinical records and sign-off](./clinical-records-and-sign-off.md) (at minimum `Penicillin — anaphylaxis`).
- `patientTabId` is open via `preview_open` on `target: {kind: "environment-port", port: $PATIENT_PORT, path: "/"}` with `reuseExistingTab: false`.

- **Ensure a clean Patient App wallet.** On `patientTabId`, `preview_wait_for` `text: "Glanis"` (allow up to 30s on first load for Metro web compilation). Always reset the wallet, because the key is written on first load and may also hold an earlier run's wallet on the same port: `preview_evaluate` `localStorage.removeItem("glanis.wallet.dev.v3"); localStorage.removeItem("glanis.wallet.dev")`, then navigate `patientTabId` back to `target: {kind: "environment-port", port: $PATIENT_PORT, path: "/"}`.
- **Set up the recovery code.** `preview_wait_for` `text: "Set up your recovery code"` (no tab bar is rendered yet). `click` button `"Generate recovery code"`, `preview_wait_for` `text: "Save this recovery code now"`, keep the displayed code only if a later recipe needs it, and `click` button `"I saved my recovery code"`. `preview_wait_for` `selector: '[role="tablist"]'` and `text: "Link a clinic"`: the clean unlinked `Settings` screen is ready.
- **Issue a link code.** On `clinicianTabId`, `click` tab `"Access & link"` (prefix match: `role=tab[name=/^Access & link/]`), then `click` button `"Issue link code"` in the `Patient app` card. `preview_wait_for` `text: "Link code — valid until"`. Take a fresh snapshot and read the literal link code displayed next to the expiry text.
- **Link the clinic in the Patient App.** On `patientTabId`, take a fresh `preview_snapshot`, confirm textbox `"Clinic server address"` contains `http://localhost:$CORE_PORT` (if not, `type` `clear: true` with `http://localhost:$CORE_PORT`), snapshot if needed, then `type` `clear: true` `text: "<LINK_CODE>"` on textbox `"Link code"` (exact name: `Settings` also has `Re-link code` and `Re-link clinic server address`). Take a fresh snapshot and `click` button `"Link"`. `preview_wait_for` `text: "Harbor Family Clinic"`. A connection card for `Harbor Family Clinic` appears in `Settings` with `Last synced`.
- **Confirm records synced to the patient wallet.** On `patientTabId`, take a fresh snapshot, `click` tab `"Records"`, and `preview_wait_for` `text: "Penicillin — anaphylaxis"` (if `No records yet` appears initially, `click` button `"Sync now"` in the header and wait for `Penicillin — anaphylaxis`). Confirm all 5 signed-off records from `Harbor Family Clinic` appear grouped under their category headings (DOM text uses mixed case such as `Allergies and intolerances`, styled uppercase via CSS).
- **Confirm header and sidebar link status in Clinician Workspace.** On `clinicianTabId`, take a fresh snapshot and `click` button `"Refresh"`. `preview_wait_for` `text: "Patient app linked"`. Take a fresh snapshot and verify the identity banner badge `Patient app linked`, Maya's sidebar row updated to `<birth date> · MRN <mrn> · app linked`, and in the `Access & link` section: `Request access` now shows the discovery form instead of the unlinked message, and the `Patient app` card shows `Patient app linked` with `Issue re-link code` and `Revoke lost device` instead of `Issue link code`. `text: "Patient app linked"` matches both the banner and the card.
- **Proof.** Capture `preview_snapshot` (`.aria.txt`) and `preview_snapshot` with `save: true` (`.png`) on `clinicianTabId` (`clinician-linked.png` + `clinician-linked.aria.txt`) and on `patientTabId` (`patient-records.png` + `patient-records.aria.txt`) under `.verify-artifacts/patient-app-linking-and-sync/<run-id>/`.

- **Feed integrity.** Run `pnpm test services/core/src/test/feed-retraction.test.ts`. The tampered feed test keeps the checkpoint valid, verifies a fresh key read and checks the cursor remains unchanged. `defers approval and sync deliveries when the source feed is offline` / `tampered` checks that approval and sync deliver nothing until the authentic feed returns, and then only the record that is still current (the retracted one is never delivered). `drops a version retracted between selection and sending from the delivery` checks approval independently of sync.

## Gotchas

- `Link a clinic` is always rendered on `Settings`, even when clinics are already linked, so it does not prove a clean wallet. Always reset `glanis.wallet.dev.v3` before a fresh journey: consecutive runs in the same checkout reuse the same deterministic `PATIENT_PORT`, and the key exists after the first load either way.
- The `Sync` header button's accessible name is `Sync now` (visible text `Sync` / `Syncing…`). The wallet also syncs every 15 seconds while unlocked.
- A sync with no news for this patient answers `304`, even when the clinic was busy elsewhere, so the checkpoint number in `Activity` stays the same. The wallet asks for a new checkpoint once the one it holds is an hour old. `pnpm test services/core/src/test/feed-idle.test.ts` covers this, with key rotation and revocation, forged tags and due results.
- Link codes are single-use and expire after 15 minutes. Attempting to reuse the same code returns `This link code is invalid or has expired`.
- Category headings in `Records` use CSS `textTransform: "uppercase"`; their DOM/ARIA text is mixed case (`"Allergies and intolerances"`, `"Medications"`, etc.).
- Clinician Workspace charts do not auto-poll (`refetchOnWindowFocus: false`). Always click `Refresh` after linking in the Patient App; `Refresh` updates both the chart and the sidebar list.
