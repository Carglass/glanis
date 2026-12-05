# Clinician sign-in and patient registration

Clinician sign-in and patient registration let a clinician authenticate into their organization's workspace via a seeded development account or an API token, register patients under that clinic, and keep each organization's patient roster isolated.

## Sub-features

- `auth-dev-account` signs in using a seeded development clinician button on the sign-in screen.
- `auth-token-form` signs in by entering a clinician API token in the `API token` form.
- `patient-register` registers a new patient with full name and birth date and opens their chart.
- `patient-persist` preserves the registered patient across page reload and exposes them via `/v1/patients`.
- `org-isolation` confirms a clinician at another organization does not see the first clinic's patients.

## How to get to it (user POV)

- Open Clinician Workspace at `/` and choose a seeded clinician button (e.g. `Dr. Amara Okafor Harbor Family Clinic`).
- Open Clinician Workspace at `/`, type a clinician token into the `API token` textbox, and choose `Sign in`.
- In the workspace sidebar, choose `+ Register`, fill in `Full name` and the birth date field, and choose `Register patient`.
- Choose `Sign out` in the sidebar to switch to another clinician account.

## Driving it with the T3 preview and curl

Preconditions:

- `scripts/doctor.sh <run-id>` passes.
- `preview_status` checked, and `clinicianTabId` is open via `preview_open` on `target: {kind: "environment-port", port: $CLINICIAN_PORT, path: "/"}` with `reuseExistingTab: false`.

- **Sign in with seeded account.** `preview_wait_for` `text: "Clinician sign-in"`. Take a fresh `preview_snapshot`, then `preview_act` `click` on button `"Dr. Amara Okafor Harbor Family Clinic"`. `preview_wait_for` `text: "Select a patient, or register a new one."`. The sidebar shows `Dr. Amara Okafor`, `Harbor Family Clinic`, and `No patients yet.`
- **Open registration form.** Take a fresh `preview_snapshot`, then `preview_act` `click` on button `"+ Register"`. `preview_wait_for` `text: "Register patient"`. Inputs for `Full name` and birth date appear in the sidebar.
- **Register a patient.** Take a fresh `preview_snapshot`, then `preview_act` `type` `clear: true` `text: "Maya Lindqvist"` on textbox `"Full name"`. Snapshot again and `type` `clear: true` `text: "1988-04-12"` on the unnamed date textbox in the sidebar form. Snapshot again and `click` button `"Register patient"`. `preview_wait_for` `text: "Issue link code"`. The main pane shows heading `Maya Lindqvist`, a locale-formatted birth date (e.g. `Born Apr 12, 1988` in `en-US`), and `1988-04-12 · not linked` in the sidebar list.
- **Verify reload persistence and API side effect.** Navigate `clinicianTabId` to `target: {kind: "environment-port", port: $CLINICIAN_PORT, path: "/"}` and `preview_wait_for` `text: "Maya Lindqvist"`. Verify via `curl -sS -w '\nHTTP %{http_code}\n' -H "Authorization: Bearer dev-okafor" "http://127.0.0.1:$CORE_PORT/v1/patients"` — HTTP `200` and JSON contains `"displayName":"Maya Lindqvist"` with `"linked":false`.
- **Verify token sign-in and organization isolation.** Take a fresh snapshot, `click` button `"Sign out"`, and `preview_wait_for` `text: "Clinician sign-in"`. Take a fresh snapshot, `type` `clear: true` `text: "dev-brandt"` on textbox `"API token"`, snapshot again, and `click` button `"Sign in"`. `preview_wait_for` `text: "Northside Hospital"`, then `preview_wait_for` `text: "No patients yet."`. The sidebar shows `Dr. Lucas Brandt`, `Northside Hospital`, and `No patients yet.` — Maya Lindqvist from Harbor Family Clinic is not visible. Confirm via `curl -sS -w '\nHTTP %{http_code}\n' -H "Authorization: Bearer dev-brandt" "http://127.0.0.1:$CORE_PORT/v1/patients"` returning `{"patients":[]}` and HTTP `200`.
- **Proof.** Capture `preview_snapshot` (for `.aria.txt`) and `preview_snapshot` with `save: true` (for `.png`) after registering Maya at Harbor (`registered.png` + `registered.aria.txt`) and after signing into Northside (`isolated.png` + `isolated.aria.txt`), plus save both `curl` outputs to `api.txt` under `.verify-artifacts/clinician-sign-in-and-patient-registration/<run-id>/`.

## Gotchas

- The clinician token lives in `sessionStorage` (`glanis.clinician.token`). Reloading the tab keeps the signed-in session; click `Sign out` to switch accounts cleanly.
- The `<input type="date">` field has no `<label>` wrapper; locate the unnamed `textbox` immediately below `Full name` in the sidebar form and type an ISO date (`YYYY-MM-DD`).
- Rendered birth dates (`Born ...`) use the browser's locale (`toLocaleDateString`), so assert `"Born"` and the year rather than hardcoding an English month string on non-US locales.
- Seeded clinician buttons are only shown when the core node runs with `GLANIS_DEV=1`.
- Every `click` and `type` invalidates earlier aria-refs. Snapshot again before the next act.
