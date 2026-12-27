# Clinician sign-in and patient registration

Clinician sign-in and patient registration let a clinician authenticate into their organization's workspace (a development account on `GLANIS_DEV=1` nodes, or OpenID Connect when the node is configured for it), register patients under that clinic, and keep each organization's patient roster isolated. The browser holds only the node's `HttpOnly` session cookie: no token is ever visible to JavaScript or stored.

## Sub-features

- `auth-dev-account` signs in using a seeded development clinician button on the sign-in screen (`POST /v1/auth/dev-login` sets the session cookie).
- `auth-no-token` confirms nothing credential-like is readable by the page (`document.cookie`, `localStorage`, `sessionStorage`, IndexedDB, Cache Storage).
- `patient-register` registers a new patient with full name and birth date and opens their chart from `Patients`.
- `patient-persist` preserves the session and the registered patient across page reload and exposes them via `/v1/patients`.
- `org-isolation` confirms a clinician at another organization does not see the first clinic's patients.

## How to get to it (user POV)

- Open Clinician Workspace at `/` and choose a seeded clinician button (e.g. `Dr. Amara Okafor physician · Harbor Family Clinic`). When the node has OIDC configured, a `Sign in with your organisation` button appears instead/as well.
- The receptionist registers from `Schedule` › `Register` or `Patients` › `+ Register` ([Front desk](./front-desk-registration-and-calendar.md)). A physician registers inside `Book` or `Walk-in`, which need an appointment type. Harbor has no receptionist and starts without types, so this recipe registers over the API.
- Choose `Sign out` at the foot of the sidebar (or `Sign out` in the `Ctrl/Cmd+K` palette) to switch to another clinician account.

## Driving it with the T3 preview and curl

Preconditions:

- `scripts/doctor.sh <run-id>` passes.
- `preview_status` checked, and `clinicianTabId` is open via `preview_open` on `target: {kind: "environment-port", port: $CLINICIAN_PORT, path: "/"}` with `reuseExistingTab: false`.

- **Sign in with seeded account.** `preview_wait_for` `text: "Clinician sign-in"`. Take a fresh `preview_snapshot`, then `preview_act` `click` on button `"Dr. Amara Okafor physician · Harbor Family Clinic"`. `preview_wait_for` `text: "Nobody is waiting for you."`. The sign-in screen lists all six seeded accounts (also `Jordan Reyes admin · Harbor Family Clinic`, `Alex Chen admin · Northside Hospital`, `Dr. Lucas Brandt physician · Northside Hospital`, `Ines Moreau nurse · Northside Hospital` and `Sam Patel receptionist · Northside Hospital`). After sign-in the sidebar shows `My day`, `Schedule`, `Patients`, `No patients left on today's list.`, `Dr. Amara Okafor` and `physician · Harbor Family Clinic`. `click` link `"Patients"`: the page reads `Registered at Harbor Family Clinic` and `No patients registered at Harbor Family Clinic yet.`, with no register button.
- **No token in the page.** `preview_evaluate` `({ cookie: document.cookie, local: localStorage.length, session: sessionStorage.length, idb: (await indexedDB.databases()).length, caches: (await caches.keys()).length })` returns `cookie: ""` and zeros.
- **Register a patient.** `curl -sS -X POST -H 'content-type: application/json' -H "Authorization: Bearer dev-okafor" -d '{"displayName":"Maya Lindqvist","birthDate":"1988-04-12"}' "http://127.0.0.1:$CORE_PORT/v1/patients"` returns the `subject` (a blank MRN is generated). Reload `/patients` and `click` `role=link[name=/^Maya Lindqvist/]`. `preview_wait_for` `text: "Born"`. The identity banner shows heading `Maya Lindqvist`, `Born <locale date> (<age>) · MRN <mrn>` and `App not linked`. In the top bar, navigation `"Open charts"` gains link `"Maya Lindqvist"` with button `"Close Maya Lindqvist"` (chart tabs are links, not ARIA tabs).
- **Verify reload persistence and API side effect.** Reload the chart URL; `preview_wait_for` `text: "Maya Lindqvist"` (the cookie session survives the reload). Verify via `curl -sS -w '\nHTTP %{http_code}\n' -H "Authorization: Bearer dev-okafor" "http://127.0.0.1:$CORE_PORT/v1/patients"` — HTTP `200` and JSON contains `"displayName":"Maya Lindqvist"` with `"linked":false`.
- **Verify organization isolation.** `click` button `"Sign out"`, `preview_wait_for` `text: "Clinician sign-in"`, `preview_evaluate` `(await fetch('/v1/auth/session')).status` returns `401` (the server session was revoked; the browser keeps the revoked cookie) and the URL is `/`. `click` button `"Dr. Lucas Brandt physician · Northside Hospital"`, then link `"Patients"` and `preview_wait_for` `text: "No patients registered at Northside Hospital yet."` (registrations are per clinic; nothing mentions Harbor). Confirm via `curl ... -H "Authorization: Bearer dev-brandt" .../v1/patients` returning `{"patients":[]}` and HTTP `200`.
- **Proof.** Capture `preview_snapshot` (for `.aria.txt`) and `preview_snapshot` with `save: true` (for `.png`) after registering Maya at Harbor (`registered.png` + `registered.aria.txt`) and after signing into Northside (`isolated.png` + `isolated.aria.txt`), plus save both `curl` outputs to `api.txt` under `.verify-artifacts/clinician-sign-in-and-patient-registration/<run-id>/`.

## Gotchas

- The session is an `HttpOnly`, `SameSite=Strict` cookie (`glanis_session` on plain-HTTP development nodes, `__Host-glanis_session` otherwise). It is shared by every `localhost` port, so two workspace tabs on different ports are the same clinician.
- Sign-in and sign-out are state-changing cookie requests: the node checks `Origin`. Through the Vite proxy the page's own origin matches the forwarded `Host`, so they work; a cross-origin page cannot sign in.
- Rendered dates use the browser's locale (`Intl.DateTimeFormat`), so assert `"Born"` and the year rather than an English month string on non-US locales.
- The row on `Patients` reads `Maya Lindqvist <birth date> · MRN <generated mrn> · not linked`; match it by prefix. Registering the same name and birth date twice at one clinic is refused with `Possible duplicate. Review MRN …` until `Confirm separate patient`.
- Seeded clinician buttons are only shown when the core node runs with `GLANIS_DEV=1`.
- Every `click` and `type` invalidates earlier aria-refs, and so does a URL change (category/sort/section live in the URL). Snapshot again, or use CSS `selector`s, before the next act.
