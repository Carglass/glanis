# Cross-clinic discovery and consent grant

Cross-clinic discovery and consent grant let a second clinic see only the non-sensitive categories a patient holds elsewhere, submit a structured access request, let the patient review safety warnings and approve sharing in their app, and let the receiving clinician open delivered records on demand.

## Sub-features

- `discovery-default-filter` exposes non-sensitive categories (e.g. `Allergies and intolerances`, `Medications`) to a newly linked second clinic while hiding sensitive records (`Mental health`, `Pregnancy`) and `Encounter notes` by default.
- `request-submit` creates a pending access request from the second clinic with categories, purpose, duration, and patient-facing reason.
- `grant-review-warnings` shows the pending request in the Patient App `Requests` tab with safety warnings when related categories (such as `Pregnancy` alongside `Medications`) are withheld.
- `grant-approve-deliver` signs and submits the grant, delivers matching records from the patient wallet, and lists metadata-only rows under `Received records` at the receiving clinic.
- `received-open` opens a delivered record on explicit clinician click (`Open`), revealing its clinical content and logging an audited read.

## How to get to it (user POV)

- Sign into Clinician Workspace as a second clinic (`Dr. Lucas Brandt`, `Northside Hospital`), register the patient, issue a link code, and link it in the Patient App `Settings` tab.
- On the patient's chart at Northside Hospital, use `Request access` to choose categories, `Purpose`, `Days`, and `Reason`, then choose `Send request`.
- In the Patient App, choose the `Requests` tab, choose `Review` on the pending request, review categories/audience/duration/warnings, and choose `Share`.
- Back in Clinician Workspace at Northside Hospital, choose `Refresh`, then choose `Open` on a row under `Received records`.

## Driving it with the T3 preview and curl

Preconditions:

- `scripts/doctor.sh <run-id>` passes.
- Patient `Maya Lindqvist` is linked to `Harbor Family Clinic` with signed-off records in `Allergies and intolerances` (`Penicillin — anaphylaxis`), `Medications` (`Sertraline 50 mg daily`), `Conditions` (`Generalized anxiety disorder`, labeled `Mental health`), and `Pregnancy` (`Pregnant, 12 weeks`), and all 4 records are synced to `patientTabId`.

- **Register and link Maya at Northside Hospital.** On `clinicianTabId`, `click` button `"Sign out"`, sign in as `"Dr. Lucas Brandt Northside Hospital"`, register `"Maya Lindqvist"` (`1988-04-12`), and `click` button `"Issue link code"`. Copy the code. On `patientTabId`, switch to tab `"Settings"`, enter the code into `"Link code"`, and `click` button `"Link"`. `preview_wait_for` `text: "Northside Hospital"`.
- **Verify default discovery manifest.** On `clinicianTabId`, `click` button `"Refresh"`. `preview_wait_for` `text: "The patient holds records from other providers in:"`. Under `Request access`, checkboxes `"Allergies and intolerances"` and `"Medications"` appear; `"Conditions"` (sensitive) and `"Pregnancy"` (auto-labeled sensitive) do not appear.
- **Send an access request.** On `clinicianTabId`, take a fresh snapshot, check `"Allergies and intolerances"` and `"Medications"`, select `"Medication review"` in combobox `"Purpose"`, enter `"Pre-operative medication review"` in textbox `"Reason"`, and `click` button `"Send request"`. `preview_wait_for` `text: "pending"`. The `Requests` list shows `Allergies and intolerances, Medications` with status `pending`.
- **Review safety warning and approve in Patient App.** On `patientTabId`, `click` tab `"Requests"`, `click` button `"Sync now"` if needed, and `preview_wait_for` `text: "Pre-operative medication review"`. Take a fresh snapshot and `click` button `"Review"`. `preview_wait_for` `text: "Share with Northside Hospital?"`. Verify the safety warning appears (`You are sharing medications but not pregnancy. Some medicines are unsafe in pregnancy.`). Capture approval-screen proof, then `click` button `"Share"`. `preview_wait_for` `text: "approved"`.
- **Verify metadata-only listing and open a received record.** On `clinicianTabId`, `click` button `"Refresh"`. `preview_wait_for` `text: "Grant active"`. Under `Shared by the patient`, `Grant active` shows `2 records delivered`, and `Received records` lists two rows showing `Content not opened` (neither title is revealed before clicking `Open`). Take a fresh snapshot and `click` button `"Open"` on the `Allergies and intolerances` row. `preview_wait_for` `text: "Penicillin — anaphylaxis"`. The row reveals `Penicillin — anaphylaxis` (`From Harbor Family Clinic`), while the `Medications` row stays `Content not opened`.
- **Verify API metadata boundary.** Query `GET /v1/patients/$NORTHSIDE_SUBJECT/chart` with `Authorization: Bearer dev-brandt`: HTTP `200`, `grants[0].status === "active"`, `grants[0].deliveredCount === 2`, and the `received` array contains metadata only (no `"Penicillin"` string).
- **Proof.** Save `approval-warning.png` + `approval-warning.aria.txt` (from `patientTabId`) and `received-opened.png` + `received-opened.aria.txt` (from `clinicianTabId`) plus `chart-api.txt` under `.verify-artifacts/cross-clinic-discovery-and-consent-grant/<run-id>/`.

## Gotchas

- The pregnancy safety warning only appears when the patient holds a `Pregnancy` record from another clinic and is sharing `Medications` without `Pregnancy`. If the Harbor seed lacks a `Pregnancy` record, the warning precondition is unmet — record a failure and do not omit the warning check.
- `PatientChart` lists received records without clinical content; listing does not count as opening. Only clicking `Open` triggers `GET /v1/received/:versionId` (which marks that record as accessed for retention/sealing on revocation).
- Opened content auto-clears after 5 minutes (`OPENED_TTL_MS`) or when navigating away from the chart.
- Keep `Medications` unopened if you plan to run [Grant revocation and audit trail](./grant-revocation-and-audit-trail.md) next so you can prove both sealing (opened allergy) and deletion (unopened medication).
