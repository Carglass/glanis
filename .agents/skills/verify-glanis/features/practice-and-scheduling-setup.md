# Practice and scheduling setup

A Northside Hospital administrator configures the clinic day: patient App check-in and booking rules, appointment types, weekly bookable blocks for each physician, visit note templates, staff access, and a de-identified audit export. Administrators never see charts or encounters.

## Sub-features

- `admin-landing` sends `Alex Chen` (admin) to `Staff accounts`, with sidebar links `Staff`, `Scheduling`, `Note templates`, `Clinical settings` and `Unsigned visits`, and no patient list or search.
- `booking-readiness` lists what the front desk still needs before it can book (physicians, an active appointment type, bookable hours for at least one physician; optionally a patient-bookable type and hours for the other physicians, listed as `○ No bookable hours yet for …`), and turns into `Ready for booking` once done.
- `clinic-settings` saves the time zone, App check-in window, App cancel/reschedule cutoff, booking horizon and whether App check-in needs the front-desk code.
- `appointment-type` adds a type with a duration, an optional note template and the `Patients may book it in the app` flag.
- `provider-block` adds a weekly block of bookable time for `Dr. Lucas Brandt`.
- `note-template` copies the built-in `SOAP note` into a clinic template that is the default for an appointment type.
- `staff-access` lists every Northside staff account with a role select and an `Active` checkbox; the admin's own row is disabled.
- `audit-export` downloads `practice-audit.json` with event times, types and staff ids only.
- `admin-boundary` refuses the admin on encounters (`403`) and the receptionist on staff administration (`403`).

## How to get to it (user POV)

- Sign in as `Alex Chen admin · Northside Hospital`. The workspace opens on `Staff` (`/practice`), with `Staff accounts` and `Audit activity`.
- Sidebar link `Scheduling` (`/schedule`) opens `Scheduling setup` with the `Booking readiness` region, then the `Clinic settings`, `Appointment types` and `Provider schedules` cards.
- `Clinical settings` (`/practice/clinical`) holds `Clinical coding and units` (`Terminology region`, `Unit system`, `Release imaging reports to the patient`, `Release automatically after (days)` (shown only when reports are held for physician review) and `Save clinical settings`; defaults `eu`, metric, immediately, 3 days; driven in [Structured clinical record](./structured-clinical-record.md)). `Note templates` (`/practice/templates`) holds `Visit note templates`.

## Driving it with the T3 preview and curl

Preconditions:

- `scripts/doctor.sh <run-id>` passes on a fresh database (this recipe creates the first appointment type and block; on a reused database, `Follow-up visit` may already exist).
- `clinicianTabId` is open on `$CLINICIAN_PORT` and shows `Clinician sign-in` (click `Sign out` first if needed).
- Know today's weekday in the clinic time zone. The default zone is `UTC`, so use `date -u +%A`.

- **Sign in as the administrator.** `click` button `"Alex Chen admin · Northside Hospital"`, `preview_wait_for` `text: "Staff accounts"`. Confirm navigation `"Clinic day"` holds links `Staff`, `Scheduling`, `Note templates`, `Clinical settings` and `Unsigned visits`, and there is no `Find patient` button.
- **Read booking readiness.** `click` link `"Scheduling"`, `preview_wait_for` `text: "Provider schedules"`. On a fresh database region `"Booking readiness"` has heading `Before the front desk can book`, with `✗ Add an active appointment type` and `✗ Add bookable hours for Dr. Lucas Brandt`. The `✗`/`✓` marks are `aria-hidden`, so they are not part of accessible names. After the type and block below it reads `Ready for booking`.
- **Save clinic settings.** On the same page, `type` `clear: true` `text: "0"` on spinbutton `"App cancel/reschedule cutoff (hours)"` so the Patient App can change same-day visits, `click` checkbox `"App check-in requires the front-desk code"` (unchecked by default), then `click` button `"Save settings"` and `preview_wait_for` `text: "Saved."`. Leave `App check-in opens (min before)` at `60` and `App check-in closes (min after)` at `30`.
- **Add an appointment type.** `click` button `"Add type"`. `type` `clear: true` `text: "Follow-up visit"` on textbox `"Name"` and `text: "20"` on spinbutton `"Duration (min)"`. Leave `Patients may book it in the app` and `Active` checked and `Note template` on `Default for the visit type`. `click` button `"Add"`, then `preview_wait_for` `text: "Patient-bookable"`. The row reads `Follow-up visit · 20 min · Patient-bookable · Active · Note: default`.
- **Add a full-day block for Dr. Lucas Brandt.** `click` button `"Add block"` under heading `Dr. Lucas Brandt`. `select` today's weekday on combobox `"Day"` (it defaults to `Monday`). `type` `clear: true` `text: "00:00"` on `locator: 'internal:label="Start"'` and on `locator: 'internal:label="End"'` (`00:00` as the end means midnight, shown as `24:00`). Set spinbutton `"Slot (min)"` to `20`, leave `From` on today, and `click` button `"Add"`. `preview_wait_for` `text: "00:00–24:00"`; the row also shows `20-min slots` and `from <today>`.
- **Make a clinic note template.** `click` link `"Note templates"`, then button `"Use as starting point"` on `SOAP note`. `type` `clear: true` `text: "Follow-up SOAP"` on textbox `"Template name"`, `select` `values: ["Follow-up visit"]` on combobox `"Default for"`, and `click` button `"Save template"`. `preview_wait_for` `text: "Follow-up visit · 4 sections"`. The built-in sections start with `.cc` and `.vitals` and come with the phrases `.normalexam` and `.rtc`.
- **Check staff access.** `click` link `"Staff"`. Under `Staff accounts`, confirm rows for `Alex Chen`, `Dr. Lucas Brandt`, `Ines Moreau` and `Sam Patel`, each with combobox `"Role for <name>"` and checkbox `Active`. The `Alex Chen` row is disabled. Do not change any control: saving signs that staff member out, which breaks a chained run, and leaving with an unsaved change asks `Discard what you entered?`.
- **Export audit activity.** `click` button `"Download audit log (JSON)"`, then `preview_status` lists `downloads[].fileName` `practice-audit.json`. Read its `path`. The array holds `seq`, `at`, `actor` (`{"kind":"clinician","id":"clin-admin"}`) and `type` (for example `clinician-signed-in`, `note-template-updated` and `audit-exported`), with no `subject` and no `details`.
- **Verify persistence and role boundaries over the API.**
  ```bash
  source .verify-artifacts/<run-id>/instance.env
  api() { curl -sS -w '\nHTTP %{http_code}\n' -H "Authorization: Bearer $1" "http://127.0.0.1:$CORE_PORT/v1$2"; }
  api dev-admin /scheduling/settings          # 200, "selfCheckInRequiresCode":true, "patientCancelCutoffHours":0
  api dev-admin /scheduling/appointment-types # 200, "name":"Follow-up visit","durationMinutes":20,"patientBookable":true
  api dev-admin /scheduling/schedule-templates # 200, "clinicianId":"clin-brandt","startTime":"00:00","endTime":"00:00","slotMinutes":20
  api dev-admin /note-templates               # 200, includes "name":"Follow-up SOAP","visitType":"Follow-up visit"
  api dev-desk /practice/staff                # 403
  ```
- **Proof.** Save `scheduling-setup.png` + `.aria.txt` (after the block is added), `practice.png` + `.aria.txt` (templates and staff), a copy of `practice-audit.json`, and the `curl` output as `api.txt` under `.verify-artifacts/practice-and-scheduling-setup/<run-id>/`.

## Gotchas

- Harbor Family Clinic has its own admin, `Jordan Reyes admin · Harbor Family Clinic` (`dev-harbor-admin`), to set up Harbor's types and bookable hours. Its physician `Dr. Amara Okafor` cannot.
- Slots only exist inside a block, from its `From` date, on its weekday in the clinic time zone. A block for another weekday leaves today's calendar empty, and later recipes need open times today. After 23:40 in the clinic time zone, no 20-minute slot is left today: wait for the next day, or add a block for tomorrow and book there.
- `App check-in requires the front-desk code` is off on a fresh database. The Patient App visits recipe expects it on.
- With the default 24-hour cutoff, the Patient App hides `Reschedule` and `Cancel visit` for visits less than a day away and shows `To change this visit now, call the clinic.`
- `ChartRoute` shows `Choose a clinic view.` to an admin who opens a patient URL, and `GET /v1/encounters/:id` returns `403` for `dev-admin`.
- A role change or suspension takes effect on the next request (`Staff authorization changed. Sign in again.`) and ends that staff member's session.
- Scheduling changes are not in the practice audit export. Template edits, clinical-settings saves (`clinical-settings-updated`), sign-ins and exports are. Patient actors export as `{"kind":"patient","id":"redacted"}`.
