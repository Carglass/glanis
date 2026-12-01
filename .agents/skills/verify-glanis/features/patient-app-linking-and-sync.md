# Patient app linking and sync

Patient app linking and sync let a clinician issue a one-time link code for a registered patient, let the patient link their app to that clinic with a fresh per-clinic key, and sync signed-off records and audit events to the patient's wallet.

## Sub-features

- `link-code-issue` generates a one-time link code with expiry in the Clinician Workspace chart header.
- `link-redeem` links the clinic in the Patient App `Settings` tab using the code and node URL.
- `link-sync-records` pulls and cryptographically verifies signed-off records into the Patient App `Records` tab.
- `link-status-reflect` updates the Clinician Workspace chart header to `Patient app linked` and sidebar to `app linked` after refresh.

## How to get to it (user POV)

- In the Clinician Workspace chart header for an unlinked patient, choose `Issue link code`.
- Open the Patient App (starts on `Settings` when no clinics are linked, or choose the `Settings` tab), enter the code into `Link code`, verify `Clinic server address`, and choose `Link`.
- Choose the `Records` tab (and `Sync` in the header if needed) to view synced clinical records, and `Activity` to see the audit trail.

## Driving it with the T3 preview

Preconditions:

- `scripts/doctor.sh <run-id>` passes with all three services (`core`, `clinician-web`, `patient-mobile`) running.
- `clinicianTabId` is open on `Maya Lindqvist`'s chart at `Harbor Family Clinic` with at least one signed-off record (e.g. `Penicillin — anaphylaxis` from [Clinical records and sign-off](./clinical-records-and-sign-off.md)).
- `patientTabId` is open via `preview_open` on `target: {kind: "environment-port", port: $PATIENT_PORT, path: "/"}` with `reuseExistingTab: false` on a clean wallet (`Link a clinic` visible).

- **Issue a link code.** On `clinicianTabId`, take a fresh `preview_snapshot`, then `preview_act` `click` on button `"Issue link code"`. `preview_wait_for` `text: "Link code — valid until"`. Take a fresh snapshot and read the literal link code displayed in the code element.
- **Link the clinic in the Patient App.** On `patientTabId`, `preview_wait_for` `text: "Link a clinic"`. Take a fresh `preview_snapshot`, confirm textbox `"Clinic server address"` contains `http://localhost:$CORE_PORT` (if not, `type` `clear: true` with `http://localhost:$CORE_PORT`), then `type` `clear: true` `text: "<LINK_CODE>"` on textbox `"Link code"`. Take a fresh snapshot and `click` button `"Link"`. `preview_wait_for` `text: "Harbor Family Clinic"`. A connection card for `Harbor Family Clinic` appears in `Settings` with `Last synced`.
- **Confirm records synced to the patient wallet.** On `patientTabId`, take a fresh snapshot, `click` tab `"Records"`, and `preview_wait_for` `text: "Penicillin — anaphylaxis"`. If `No records yet` appears initially, `click` button `"Sync now"` in the header and wait for `Penicillin — anaphylaxis`. The record displays under `ALLERGIES AND INTOLERANCES` with `Harbor Family Clinic`.
- **Confirm link status in Clinician Workspace.** On `clinicianTabId`, take a fresh snapshot and `click` button `"Refresh"`. `preview_wait_for` `text: "Patient app linked"`. The chart header replaces the link code with badge `Patient app linked`, and `Request access` shows the discovery form instead of the unlinked message.
- **Proof.** Capture `preview_snapshot` with `save: true` on `clinicianTabId` (`clinician-linked.png` + `clinician-linked.aria.txt`) and on `patientTabId` (`patient-records.png` + `patient-records.aria.txt`) under `.verify-artifacts/patient-app-linking-and-sync/<run-id>/`.

## Gotchas

- Link codes are single-use and expire after 15 minutes. Attempting to reuse the same code returns `This link code is invalid or has expired`.
- On the first load of `patientTabId`, Expo Metro compiles the web bundle on demand; use `preview_wait_for` `text: "Link a clinic"`, never a fixed sleep.
- The Patient App web build displays `Development build — wallet is not encrypted on this platform` and stores wallet state in `localStorage` (`glanis.wallet.dev`). If you previously ran another journey on the same `$PATIENT_PORT`, clear `localStorage.removeItem("glanis.wallet.dev")` and reload before linking.
- Clinician Workspace charts do not auto-poll (`refetchOnWindowFocus: false`). Always click `Refresh` after linking in the Patient App.
