# Front desk registration and calendar

The Northside receptionist registers patients with an MRN and contact details, finds them by any identifier, issues Patient App link codes, and runs the day calendar: booking, rescheduling, cancelling, checking in, walk-ins, and the per-appointment status history. The desk never sees clinical content.

## Sub-features

- `walk-in-retry` keeps one visit when the first response is lost.
- `desk-landing` sends `Sam Patel` (receptionist) to `Schedule` (`/schedule`), with sidebar links `Schedule` and `Patients`, and today's patients grouped `Late`, `Arriving next`, `Waiting` and `In a room`.
- `register-full` registers a patient with `Full name`, `Date of birth`, `MRN (optional)`, `Phone` and `Email`. A blank MRN gets a generated one.
- `duplicate-guard` refuses a second registration matching name with birth date, email or phone (`409 possible_duplicate`) until `Confirm separate patient`. An MRN already in the clinic is always refused (`409 conflict`, `MRN already assigned in this clinic.`).
- `search-identifiers` filters `Patients`, and the booking patient picker, by name, birth date, MRN, email or phone digits. Several words match in any order and in any of these fields (`haddad 1979`). `Patients` reads `Registered at Northside Hospital`.
- `registration-view` opens a patient as `Registration` + `Patient app` cards, not the chart, with `Edit details` and `Issue link code`.
- `booking-not-ready` names what is missing on `Schedule` (`Booking is not set up: no appointment types, no bookable hours.`), disables `Book` (and `Walk-in` only when there are no appointment types or no physicians), and marks a provider column without hours `No bookable hours`. Bookable hours are shaded in the grid.
- `no-match-elsewhere` explains, when the booking or walk-in patient search finds no one, that patients register separately at each clinic, without naming any other clinic, and offers `Register new patient` in place. The new registration is selected for the booking.
- `intake-card` fills the registration from the intake card a patient made in the Patient App (textbox `Intake card from the patient's app (optional)`; its accessible name also includes the hint below it, so match it with `role=textbox[name=/^Intake card from the patient's app/]`).
- `empty-slots-reason` says why a day has no open times (no bookable hours that day, hours already passed, fully booked, no hours set up) and offers `Next open: <time>` (with ` · <provider>` when booking for any provider). When rescheduling, the fully-booked text names the provider: `Fully booked on <day> for <provider>.`
- `book` books an open slot for a patient, type and provider (or `Any provider`).
- `reschedule` moves an appointment with `Move appointment`, and the history records both times.
- `cancel` cancels with a required reason.
- `walk-in` checks a patient in now and opens the encounter for the care team.
- `check-in-code` shows today's six-digit `Check-in code` for the Patient App.
- `no-show` stays disabled until the appointment start (`Available once the appointment starts`).
- `reason-redaction` hides the reason for visit from the desk. Clinical staff see it.

## How to get to it (user POV)

- Sign in as `Sam Patel receptionist · Northside Hospital`. The workspace opens on `Schedule`.
- `Register` in the `Schedule` toolbar opens the registration form beside the calendar; `Patients` has the same form under `+ Register`. Selecting someone on `Patients` opens their registration view. Selecting someone in today's list opens their appointment, with `Check in` ready.
- The `Schedule` toolbar has `Walk-in`, `Book`, the `Check-in code`, the `Day` / `Provider week` views and date navigation. Clicking an appointment opens complementary `"Details"` with `Check in`, `Reschedule`, `Cancel`, `No-show` and a collapsed `Status history`. Leaving a form with something typed in it asks `Discard what you entered?` (a `confirm` dialog: answer with `preview_dialog`); so does leaving a half-filled registration on `Patients`.

## Driving it with the T3 preview and curl

Preconditions:

- [Practice and scheduling setup](./practice-and-scheduling-setup.md) is done: `Follow-up visit` exists and `Dr. Lucas Brandt` has a block covering the rest of today.
- `clinicianTabId` shows `Clinician sign-in` (click `Sign out` first if needed).
- At least three of Dr. Brandt's 20-minute slots remain today (clinic time). Late at night, the block runs out: run the chain the next day from a fresh run id (on the same instance, MRN `NS-1001` is already taken and registration fails with `409 conflict`).

- **Sign in at the desk.** `click` button `"Sam Patel receptionist · Northside Hospital"`, `preview_wait_for` `text: "Check-in code"`. Navigation `"Clinic day"` holds links `Schedule` and `Patients`. Read the six-digit code from `preview_evaluate` `document.querySelector('[title^="Patient App check-in code"] strong').textContent` and keep it for the Patient App visits recipe.
- **Register a patient with identifiers.** `click` link `"Patients"`, then button `"+ Register"`. `type` `clear: true` `text: "Noor Haddad"` on textbox `"Full name"`, `text: "1979-03-22"` on `locator: 'internal:label="Date of birth"'`, `text: "NS-1001"` on textbox `"MRN (optional)"`, `text: "+1 555 0100 222"` on textbox `"Phone"` and `text: "noor@example.org"` on textbox `"Email"`. `click` button `"Register patient"`, then `preview_wait_for` `text: "Noor Haddad · 1979-03-22"`. The page shows `Registration` with `MRN NS-1001 · +1 555 0100 222 · noor@example.org` and a `Patient app` card with `Issue link code`, but no chart tabs. Her link on `Patients` is `"Noor Haddad <locale birth date> · MRN NS-1001 · not linked"`.
- **Search by identifier.** `click` link `"Patients"`, then `type` `clear: true` `text: "555-0100"` on searchbox `"Search patients"`: navigation `"Patients"` still lists `Noor Haddad`. Repeat with `NS-1001`, `noor@`, `haddad noor` and `haddad 1979`, then `text: "zzz"` shows `No one registered at Northside Hospital matches.` followed by the separate-registration hint. Clear the search afterwards.
- **Duplicate guard (API).** Registering the same name and birth date again is refused:
  ```bash
  curl -sS -w '\nHTTP %{http_code}\n' -X POST -H 'content-type: application/json' -H "Authorization: Bearer dev-desk" \
    -d '{"displayName":"Noor Haddad","birthDate":"1979-03-22"}' "http://127.0.0.1:$CORE_PORT/v1/patients"
  ```
  Expect HTTP `409` with `"code":"possible_duplicate"` and `Review MRN NS-1001`. In the UI, the same form shows that alert and a `Confirm separate patient` button. Do not click it in a chained run.
- **Not set up yet (fresh database, before the practice setup recipe).** Signed in as the desk, `Schedule` shows status `Booking is not set up: no appointment types, no bookable hours. A practice administrator sets this up under Scheduling.`, `Book` and `Walk-in` are disabled, and the `Dr. Lucas Brandt` column head reads `No bookable hours`. Skip this in a chained run that already did the setup.
- **No match, register in place.** First register `Lena Park` at Harbor only, so the step proves another clinic's patient is neither matched nor named (in a chained run Maya no longer works: she is already at Northside too):
  ```bash
  curl -sS -w '\nHTTP %{http_code}\n' -X POST -H 'content-type: application/json' -H "Authorization: Bearer dev-okafor" \
    -d '{"displayName":"Lena Park","birthDate":"1990-06-15"}' "http://127.0.0.1:$CORE_PORT/v1/patients"
  ```
  Expect HTTP `200`. Then `click` link `"Schedule"`, then button `"Book"`. `type` `text: "Lena"` on `role=complementary[name="Details"] >> role=textbox[name="Find patient"]`. The status reads `No one registered at Northside Hospital matches “Lena”. Patients register separately at each clinic. …` and never names Harbor. `click` button `"Register new patient"`: textbox `"Full name"` holds `Lena`. Then either:
  - **with an intake card:** in the Patient App, open `Settings` › `New clinic?`, `type` `Lena Park` on textbox `"Full name"` and `1990-06-15` on textbox `"Date of birth (YYYY-MM-DD)"`, `click` button `"Make intake card"` and read the `Intake card` text. Back in `Details`, `type` it on `role=textbox[name=/^Intake card from the patient's app/]` (the exact name does not match, because it includes the hint); the form says `Filled in from the patient's intake card.` and `Full name` reads `Lena Park`;
  - **without a card:** `type` `clear: true` `text: "Lena Park"` on textbox `"Full name"` and `text: "1990-06-15"` on `locator: 'internal:label="Date of birth"'`.

  `click` button `"Register patient"`: combobox `"Patient"` now selects `Lena Park · 1990-06-15 · MRN …`. In a chained run, close the panel with button `"Close"` (accept the discard dialog) without booking her, so the counts below stay right.
- **Why no open times.** `click` toolbar button `"Book"` again. In `Details`, `select` `values: ["Follow-up visit (20 min)"]` on combobox `"Appointment type"`, then `type` `clear: true` a day without a block (for example the coming Saturday, `YYYY-MM-DD`) on `locator: 'role=complementary[name="Details"] >> internal:label="Day"'`. The status reads `No provider has bookable hours on <day> that fit this appointment type.` with button `Next open: <date, time> · <provider>`; clicking it moves `Day` there and lists `Open times`. Close the panel with button `"Close"` and accept the discard dialog.
- **Book an appointment.** `click` link `"Schedule"`, then button `"Book"`. Inside complementary `"Details"`, `select` `values: ["Noor Haddad · 1979-03-22 · MRN NS-1001"]` on combobox `"Patient"` and `values: ["Follow-up visit (20 min)"]` on combobox `"Appointment type"`. Leave `Provider` on `Any provider`. `click` the first open time with `locator: 'role=listbox[name="Open times"] >> role=option >> nth=0'` (options read `05:00 PM · Dr. Lucas Brandt` in the clinic time zone), `type` `text: "Blood pressure follow-up"` on textbox `"Reason for visit (optional)"`, and `click` `role=complementary[name="Details"] >> role=button[name="Book"]` (the toolbar has another `Book`). `preview_wait_for` `text: "1 scheduled"`. The appointment button's title is `Noor Haddad · Follow-up visit · Scheduled`, but its accessible name starts with the time (`02:20 PM Noor Haddad Follow-up visit · Scheduled`), so locate it with `role=button[name=/Noor Haddad.*Follow-up visit · Scheduled/]`. Its details show `booked by staff`, `Scheduled` and, under `Status history`, `booked · <time> · Sam Patel`. Keep this appointment: the Patient App checks in to it.
- **Book, reschedule and cancel a second appointment.** Book again as above, picking `nth=0` (the next free slot). In its `Details` (shown after booking), `click` button `"Reschedule"`, `click` the last free time with `role=complementary[name="Details"] >> role=option >> nth=-1` (the picker also lists the current slot first, so the last one differs when three slots were free; if the picker shows `The bookable hours on <day> have already passed.` or `Fully booked on <day> for <provider>.`, or its last option is the current time, the day has run out of slots, so run the chain the next day from a fresh run id (on the same instance, MRN `NS-1001` is already taken and registration fails with `409 conflict`)), then button `"Move appointment"`. `click` `Status history` and `preview_wait_for` `text: "rescheduled"`: history reads `rescheduled · … — from <old> to <new>`, and `<old>` and `<new>` must differ. `click` `role=complementary[name="Details"] >> role=button[name="Cancel"]`, `type` `text: "Patient called to cancel"` on `role=complementary[name="Details"] >> role=textbox[name="Reason"]`, `click` button `"Cancel appointment"`, then `preview_wait_for` `text: "1 cancelled"`. The details show `Cancelled: Patient called to cancel`, and the action buttons are gone.
- **No-show is gated.** On any future `Scheduled` appointment, button `"No-show"` is disabled with title `Available once the appointment starts`.
- **Walk-in.** `click` toolbar button `"Walk-in"`. Inside `Details`, `select` the patient, `Follow-up visit (20 min)` and `values: ["Dr. Lucas Brandt"]` on combobox `"Provider"`. `type` `text: "Headache for three days"` on textbox `"Reason for visit (optional)"`, then `click` button `"Check in walk-in"`. `preview_wait_for` `text: "1 checked in"`. The details show `Follow-up visit · walk-in · booked by staff`, `Checked in <time> via front desk` and history `walked-in` + `checked-in`. This opens the encounter that [Encounter rooming, documentation and signing](./encounter-rooming-documentation-and-signing.md) documents.
- **Issue a link code.** In that `Details`, `click` link `"Registration & app link"`, then button `"Issue link code"`. `preview_wait_for` `text: "Link code — valid until"` and read the 10-character code below it for the Patient App.
- **Verify persistence and redaction over the API.**
  ```bash
  DAY="$(date -u +%Y-%m-%d)"
  for who in dev-desk dev-brandt; do
    curl -sS -w '\nHTTP %{http_code}\n' -H "Authorization: Bearer $who" \
      "http://127.0.0.1:$CORE_PORT/v1/scheduling/appointments?from=${DAY}T00:00:00Z&to=${DAY}T23:59:59Z"
  done
  ```
  Both return `200` with three appointments: `scheduled`, `cancelled` (with `cancelReason`) and the walk-in `checked_in` (`"walkIn":true` with an `encounterId`). For `dev-desk` every `reasonForVisit` is `null`. For `dev-brandt` they read `Blood pressure follow-up` and `Headache for three days`. `GET /v1/scheduling/appointments/<id>/history` returns the same actions as `Status history`.
- **Proof.** Save `registered.png` + `.aria.txt`, `calendar.png` + `.aria.txt` (with the history panel of the cancelled appointment), `walk-in.png` + `.aria.txt`, and `api.txt` under `.verify-artifacts/front-desk-registration-and-calendar/<run-id>/`.

- **Lost response.** In a separate run before submitting the walk-in, use `preview_evaluate` with `window.originalFetch = window.fetch; window.fetch = async (...args) => { const r = await window.originalFetch(...args); if (r.ok && r.url.endsWith("/scheduling/walk-ins")) { window.fetch = window.originalFetch; throw new TypeError("Lost response") } return r }`. Submit twice without changing the form. Reload the calendar and verify one checked-in walk-in and one pair of history events.

## Gotchas

- The receptionist never sees the reason for visit. Booking and walk-in forms accept it, but the desk's details panel and API responses show none. Do not report this as a lost field: read it back as `dev-brandt`.
- The calendar's times (`05:00 PM`) use the clinic time zone. Tracker and encounter times use the browser's time zone, so the same visit can show two different clock times.
- `Check in` is offered only for today's appointments: for a scheduled appointment on another day the details show `Check-in is only possible on the day of the appointment.` and no check-in form (the API answers `409` `Only today's appointments can be checked in`). `No-show` is disabled until the start time has passed.
- `Book` appears twice (toolbar and form). Scope the submit with `role=complementary[name="Details"]`. The same goes for `Cancel` (details action vs. elsewhere) and `Reason`.
- `Show cancelled & no-shows` is unchecked by default, so cancelled and no-show rows are missing from the grid. The summary counts still include them.
- A receptionist opening `/patients/<subject>` gets the registration view. Notes, records and encounters are not reachable (`GET /v1/encounters/:id` returns `403` for `dev-desk`).
- Links on `Patients` read `<name> <birth date> · MRN <mrn> · not linked|app linked`. Match them with a prefix regex such as `role=link[name=/^Noor Haddad/]`.
