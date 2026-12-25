# Patient App visits

A patient linked to Northside Hospital sees desk-booked and self-booked visits in the Patient App `Visits` tab. From there they book patient-bookable types, move or cancel visits within the clinic's cutoff, and check in from the waiting room with the front-desk code inside the clinic's window.

## Sub-features

- `stale-visit` refreshes a visit changed by the desk before a patient edit. Repeat with Check in open and the desk moving the visit within the check-in window. Submit the original form and verify the revised time appears and the visit remains scheduled.
- `visits-list` lists every visit with its status (`Booked`, `Checked in`, `Cancelled`, `Missed`), type, clinician and reason.
- `app-book` books a patient-bookable type with `First available` or a specific clinician, a day and a time.
- `app-empty-reason` says why the chosen dates offer no times (for example `Every time in these dates is taken.` or `No bookable hours in these dates fit this visit type.`) and offers `Next open: <day> <time>`, which jumps the day picker there.
- `app-reschedule` moves a visit (`Pick a new time` → `Move visit`).
- `app-cancel` cancels a visit at once, with no confirmation.
- `app-check-in` checks in with the daily code, an optional reason, and confirmed contact details.
- `fresh-contact` opens check-in with the phone and email the clinic holds now, even if they changed while `Visits` was open. If they cannot be fetched, `Could not reach Northside Hospital` offers `Back` and `Try again` instead of the form.
- `check-in-code-refusal` refuses a wrong code on the server (`Enter the check-in code shown at the front desk.`).
- `check-in-window` hides check-in outside the window and shows `Check in from this app from <time> on <day>.`

## How to get to it (user POV)

- Patient App → `Settings`: link Northside with a desk-issued link code.
- Patient App → tab `Visits`: `Book a visit`, then for each upcoming visit `I'm here — check in`, `Reschedule` and `Cancel visit`.

## Driving it with the T3 preview and curl

Preconditions:

- [Practice and scheduling setup](./practice-and-scheduling-setup.md) ran: cancel cutoff `0`, check-in code required.
- [Front desk registration and calendar](./front-desk-registration-and-calendar.md) ran: `Noor Haddad` has a scheduled `Follow-up visit` starting within the next 60 minutes, a cancelled one, and a walk-in. You hold today's check-in code and a fresh link code.
- `patientTabId` is open on `$PATIENT_PORT` with a clean wallet. Follow the reset and recovery-code setup in `features/README.md`. A wallet that already holds Harbor Family Clinic from the Maya chain must be reset first.

- **Link Northside.** In `Settings`, `type` `clear: true` the link code on textbox `"Link code"` (the exact name: `Re-link code` also exists), `click` button `"Link"`, and `preview_wait_for` `text: "Northside Hospital"`.
- **See desk bookings.** `click` tab whose name starts with `Visits` (`role=tab[name=/^Visits/]`). The list shows `Booked` (with `“Blood pressure follow-up”`, `I'm here — check in`, `Reschedule`, `Cancel visit`), `Cancelled` and the walk-in as `Checked in`.
- **Book from the app.** `click` button `"Book a visit"`. The type chip `Follow-up visit · 20 min` and `First available` are preselected (chips are `role=checkbox`; a selected chip's accessible name gains a `✓ ` prefix, so match selected chips with a regex such as `name=/Follow-up visit/`). `click` a later day chip such as `role=checkbox[name="<Ddd D Mmm>"]` (day chips list only dates with open times), then a time chip such as `role=checkbox[name="09:00 · Dr. Lucas Brandt"]`. `type` `text: "Medication review"` with `locator: 'internal:attr=[placeholder="Reason for visit (optional)"]'`, then `click` button `"Book"`. `preview_wait_for` `text: "Booked for"`. The new visit shows `Check in from this app from <start − 60 min> on <day>.` and no check-in button.
- **Reschedule from the app.** On the new visit, `click` its `Reschedule`. Visits are listed upcoming first, so use `role=button[name="Reschedule"] >> nth=1` while today's visit still shows `Reschedule`, and `nth=0` once it has started (a started visit loses `Reschedule` and `Cancel visit`). The form opens as `Pick a new time` with that clinician preselected. `click` the same day chip, then a different time chip (here names have no clinician suffix, for example `role=checkbox[name="09:40"]`), and `click` button `"Move visit"`. `preview_wait_for` `text: "Moved to"`.
- **Cancel from the app.** Check again whether today's visit still shows `Cancel visit`: if so `click` `role=button[name="Cancel visit"] >> nth=1`, otherwise `nth=0`, then `preview_wait_for` `text: "Your visit was cancelled."`. The visit now reads `Cancelled`.
- **Refuse a wrong check-in code.** `click` button `"I'm here — check in"` on today's visit. The form shows `Follow-up visit with Dr. Lucas Brandt at <time>`, textbox `"Check-in code"`, the reason prefilled from booking, and the phone and email from registration. `type` `clear: true` `text: "000000"` (use `000001` instead if the desk code is `000000`) on textbox `"Check-in code"`, `click` button `"Check in"`, and `preview_wait_for` `text: "Enter the check-in code shown at the front desk."`.
- **Check in with the real code.** `type` `clear: true` the desk code on textbox `"Check-in code"`, `click` button `"Check in"`, and `preview_wait_for` `text: "You're checked in."`. The visit now reads `Checked in`.
- **Confirm at the desk and over the API.** As `Sam Patel`, the appointment's details show `Checked in <time> via Patient App`, with `Status history` entries attributed to the patient with `(Patient App)`. Then:
  ```bash
  DAY="$(date -u +%Y-%m-%d)"
  curl -sS -w '\nHTTP %{http_code}\n' -H "Authorization: Bearer dev-brandt" \
    "http://127.0.0.1:$CORE_PORT/v1/scheduling/appointments?from=${DAY}T00:00:00Z&to=${DAY}T23:59:59Z"
  ```
  Expect HTTP `200`, the checked-in visit with `"checkInSource":"patient-app"` and an `encounterId`, and the app-booked visit (on its own day: widen `to`) with `"bookedBy":"patient"` and `"status":"cancelled"`. The `Unsigned encounters` tracker now has a second `Arrived` row.
- **Proof.** Save `visits-booked.png` + `.aria.txt`, `check-in-refused.png` + `.aria.txt`, `checked-in.png` + `.aria.txt`, and `api.txt` under `.verify-artifacts/patient-app-visits/<run-id>/`.

- **Stale visit.** In a separate run, open `Reschedule` on a future visit. Move that visit at the desk. Submit a different free slot in the app. Expect a conflict, a return to the list and the desk’s new time. Repeat with `Cancel visit` before the next automatic list refresh. Reload the calendar and confirm that the visit stays scheduled at the desk’s time.
- **Contact edited elsewhere.** In a separate run, leave `Visits` open on a visit that offers check-in and change the patient's phone at the desk. `click` button `"I'm here — check in"` and expect the new phone in the form. Then choose `Back`, stop Core and open check-in again. Expect `Could not reach Northside Hospital`. Restart Core, `click` button `"Try again"` and expect the form.

## Gotchas

- An open `Visits` list refreshes only its visits, every 60 seconds. Visit types, clinicians, time zone and contact details refresh when the tab opens, after an action, and when a booking, reschedule or check-in form opens.
- Check-in needs a visit that starts today, within `App check-in opens (min before)` (default 60) before the start and `closes (min after)` (default 30) after it. The desk books the first open slot today for this reason. Outside the window, the app shows `Check in from this app from …` or `Please check in at the front desk.`
- With the default 24-hour cutoff, `Reschedule` and `Cancel visit` are replaced by `To change this visit now, call the clinic.` for visits within a day. This recipe relies on setting the cutoff to `0`.
- `Cancel visit` acts at once, with no confirmation and no reason.
- App times are 24-hour in the clinic time zone (`17:00`). The desk shows `05:00 PM`.
- Only types with `Patients may book it in the app` are offered. Without any, the book form has no `Visit type` chips.
- The wrong-code refusal comes from the server (`403`). It is not client-side validation, so it proves the code is enforced.
