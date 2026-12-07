# Patient app linking and sync

Patient app linking and sync let a clinician issue a one-time link code for a registered patient, let the patient link their app to that clinic with a fresh per-clinic key, and sync signed-off records and audit events to the patient's wallet.

## Sub-features

- `link-code-issue` generates a one-time link code with expiry in the Clinician Workspace chart header.
- `link-redeem` links the clinic in the Patient App `Settings` tab using the code and node URL.
- `link-sync-records` pulls and cryptographically verifies signed-off records into the Patient App `Records` tab.
- `link-status-reflect` updates both the Clinician Workspace identity banner (`Patient app linked`) and the sidebar patient row (`app linked`) after clicking `Refresh`.

## How to get to it (user POV)

- In the Clinician Workspace chart header for an unlinked patient, choose `Issue link code`.
- Open the Patient App (starts on `Settings` when no clinics are linked, or choose the `Settings` tab), enter the code into `Link code`, verify `Clinic server address`, and choose `Link`.
- Choose the `Records` tab (and `Sync` in the header if needed) to view synced clinical records, and `Activity` to see the audit trail.

## Driving it with the T3 preview

Preconditions:

- `scripts/doctor.sh <run-id>` passes with all three services (`core`, `clinician-web`, `patient-mobile`) running.
- `clinicianTabId` is open on `Maya Lindqvist`'s chart at `Harbor Family Clinic` with the 5 signed-off records from [Clinical records and sign-off](./clinical-records-and-sign-off.md) (at minimum `Penicillin — anaphylaxis`).
- `patientTabId` is open via `preview_open` on `target: {kind: "environment-port", port: $PATIENT_PORT, path: "/"}` with `reuseExistingTab: false`.

- **Ensure a clean Patient App wallet.** On `patientTabId`, wait for the Patient App shell to mount with `preview_wait_for` `selector: '[role="tablist"]'` (allow up to 30s on first load for Metro web compilation; the tab bar renders regardless of whether a stale wallet opened on `Records` or `Settings`). Check for a stale wallet from an earlier run on the same port using `preview_evaluate`: `localStorage.getItem("glanis.wallet.dev")`. If it is non-null, run `localStorage.removeItem("glanis.wallet.dev")` via `preview_evaluate` and navigate `patientTabId` back to `target: {kind: "environment-port", port: $PATIENT_PORT, path: "/"}`. Then `preview_wait_for` `text: "Link a clinic"` to confirm the clean unlinked `Settings` screen is ready.
- **Issue a link code.** On `clinicianTabId`, take a fresh `preview_snapshot`, then `preview_act` `click` on button `"Issue link code"`. `preview_wait_for` `text: "Link code — valid until"`. Take a fresh snapshot and read the literal link code displayed next to the expiry text.
- **Link the clinic in the Patient App.** On `patientTabId`, take a fresh `preview_snapshot`, confirm textbox `"Clinic server address"` contains `http://localhost:$CORE_PORT` (if not, `type` `clear: true` with `http://localhost:$CORE_PORT`), snapshot if needed, then `type` `clear: true` `text: "<LINK_CODE>"` on textbox `"Link code"`. Take a fresh snapshot and `click` button `"Link"`. `preview_wait_for` `text: "Harbor Family Clinic"`. A connection card for `Harbor Family Clinic` appears in `Settings` with `Last synced`.
- **Confirm records synced to the patient wallet.** On `patientTabId`, take a fresh snapshot, `click` tab `"Records"`, and `preview_wait_for` `text: "Penicillin — anaphylaxis"` (if `No records yet` appears initially, `click` button `"Sync now"` in the header and wait for `Penicillin — anaphylaxis`). Confirm all 5 signed-off records from `Harbor Family Clinic` appear grouped under their category headings (DOM text uses mixed case such as `Allergies and intolerances`, styled uppercase via CSS).
- **Confirm header and sidebar link status in Clinician Workspace.** On `clinicianTabId`, take a fresh snapshot and `click` button `"Refresh"`. `preview_wait_for` `text: "Patient app linked"`. Take a fresh snapshot and verify BOTH the identity banner badge `Patient app linked` AND Maya's sidebar row updated to `<birth date> · app linked`, and the `Access & link` section's `Request access` now shows the discovery form instead of the unlinked message.
- **Proof.** Capture `preview_snapshot` (`.aria.txt`) and `preview_snapshot` with `save: true` (`.png`) on `clinicianTabId` (`clinician-linked.png` + `clinician-linked.aria.txt`) and on `patientTabId` (`patient-records.png` + `patient-records.aria.txt`) under `.verify-artifacts/patient-app-linking-and-sync/<run-id>/`.

## Gotchas

- `Link a clinic` is always rendered on `Settings`, even when clinics are already linked. Always check `localStorage.getItem("glanis.wallet.dev") === null` via `preview_evaluate` to verify a clean wallet, because consecutive runs in the same checkout reuse the same deterministic `PATIENT_PORT`.
- Link codes are single-use and expire after 15 minutes. Attempting to reuse the same code returns `This link code is invalid or has expired`.
- Category headings in `Records` use CSS `textTransform: "uppercase"`; their DOM/ARIA text is mixed case (`"Allergies and intolerances"`, `"Medications"`, etc.).
- Clinician Workspace charts do not auto-poll (`refetchOnWindowFocus: false`). Always click `Refresh` after linking in the Patient App; `Refresh` updates both the chart and the sidebar list.
