# Cross-clinic discovery and consent grant

Cross-clinic discovery and consent grant let a second clinic see only the non-sensitive categories a patient holds elsewhere, submit a structured access request, let the patient review safety warnings and approve sharing in their app, and let the receiving clinician open delivered records on demand.

## Sub-features

- `discovery-default-filter` exposes non-sensitive discoverable categories (`Allergies and intolerances`, `Medications`) to a newly linked second clinic while hiding sensitive records (`Conditions` labeled `Mental health`, `Pregnancy` auto-labeled `Sexual & reproductive health`) and `Encounter notes` by default.
- `request-submit` creates a pending access request from the second clinic, displays the `Request sent to the patient` confirmation status, and lists the request as `pending`.
- `grant-review-warnings` shows the pending request in the Patient App `Requests` tab with safety warnings when `Medications` are shared without `Pregnancy`.
- `grant-approve-deliver` signs and submits the grant, delivers matching records from the patient wallet, and lists metadata-only rows in the `Received records` table (`Sharing` section) at the receiving clinic.
- `refused-delivery` offers a record the clinic refused again after 5 minutes in the background, or at once on `Sync now`, and explains the refusal in the Patient App `Activity` tab.
- `received-open` opens a delivered record on explicit clinician click (`Open`), revealing its clinical content and logging an audited read.

## How to get to it (user POV)

- Sign into Clinician Workspace as a second clinic (`Dr. Lucas Brandt`, `Northside Hospital`), register the patient, issue a link code, and link it in the Patient App `Settings` tab.
- On the patient's chart at Northside Hospital, use `Request access` to choose categories, `Purpose`, `Days`, and `Reason`, then choose `Send request`.
- In the Patient App, choose the `Requests` tab, choose `Review` on the pending request, review categories/audience/duration/warnings, and choose `Share`.
- Back in Clinician Workspace at Northside Hospital, choose `Refresh`, then open the `Sharing` section and choose `Open` on a row of the `Received records` table.

## Driving it with the T3 preview and curl

Preconditions:

- `scripts/doctor.sh <run-id>` passes.
- [Patient app linking and sync](./patient-app-linking-and-sync.md) has completed in the same run: `Maya Lindqvist` is linked to `Harbor Family Clinic` with all 5 signed-off records (`Allergies and intolerances`, `Medications`, sensitive `Conditions`, `Encounter notes`, and `Pregnancy`) synced to `patientTabId`.

- **Register and link Maya at Northside Hospital.** On `clinicianTabId`, `click` button `"Sign out"`, sign in as `"Dr. Lucas Brandt physician · Northside Hospital"`, register `Maya Lindqvist` (`1988-04-12`) over the API as `dev-brandt` (see [sign-in and registration](./clinician-sign-in-and-patient-registration.md)), open her from `Patients`, `click` tab `"Sharing"`, and `click` button `"Issue link code"`. Copy the code. On `patientTabId`, switch to tab `"Settings"`, enter the code into `"Link code"`, snapshot and `click` button `"Link"`. `preview_wait_for` `text: "Northside Hospital"`.
- **Verify default discovery manifest.** On `clinicianTabId`, take a fresh snapshot and `click` button `"Refresh"`. `preview_wait_for` `text: "The patient holds records from other providers in:"` (in `Sharing`). Take a fresh snapshot and verify group `"Categories (leave empty for an open request)"` offers exactly checkboxes `"Allergies and intolerances"` and `"Medications"` — and does **not** offer `"Conditions"` (labeled `Mental health`), `"Encounter notes"` (hidden by default), or `"Pregnancy"` (auto-labeled `Sexual & reproductive health`). Limit this check to that group: the `Sensitive scopes, if clinically relevant` group always lists every label, including `Mental health` and `Sexual & reproductive health`.
- **Send an access request.** On `clinicianTabId`, check `"Allergies and intolerances"` and `"Medications"` under `Categories (leave empty for an open request)`, select `"Medication review"` in combobox `"Purpose"`, enter `"Pre-operative medication review"` in textbox `"Reason"`, snapshot and `click` button `"Send request"`. `preview_wait_for` `text: "Request sent to the patient"`. Take a fresh snapshot and verify both the `status` confirmation `"Request sent to the patient"` and the `Requests` list showing `Allergies and intolerances, Medications` with badge `pending`.
- **Review safety warning and approve in Patient App.** On `patientTabId`, take a fresh snapshot, `click` the `Requests` tab (note its accessible name may include a pending badge, e.g. `"Requests 1 pending"`), `click` button `"Sync now"` if needed, and `preview_wait_for` `text: "Pre-operative medication review"`. Take a fresh snapshot and `click` button `"Review"`. `preview_wait_for` `text: "Share with Northside Hospital?"`. Verify the pregnancy safety warning appears (`⚠ You are sharing medications but not pregnancy. Some medicines are unsafe in pregnancy.`). Capture approval-screen proof before approving, then snapshot and `click` button `"Share"`. `preview_wait_for` `text: "approved"`.
- **Verify metadata-only listing and open one received record.** On `clinicianTabId`, take a fresh snapshot and `click` button `"Refresh"` and `preview_wait_for` `text: "granted"` (the request badge in `Sharing`). Then `click` the tab whose name starts with `Sharing` (it reads `Sharing2`) and `preview_wait_for` `text: "Grant active"` — that text renders only inside this tab. Verify `Grants` shows `Grant active` with `2 records delivered, last <time>` and `Received records` lists two rows showing `Not opened` (neither title is revealed before clicking `Open`). `click` button `"Open"` on the `Allergies and intolerances` row only (`role=row[name=/Allergies and intolerances/i] >> role=button[name="Open"]`). `preview_wait_for` `text: "Penicillin — anaphylaxis"`. Confirm `Penicillin — anaphylaxis` and `Confirmed childhood reaction` are revealed in the row whose `From` column reads `Harbor Family Clinic`, while `Medications` stays `Not opened`. Opened content shows `Hidden at <time> · Hide`: it is wiped after 5 minutes (wall clock), when switching patient or closing the tab, and on lock or sign-out.
- **Verify API metadata boundary and capture IDs for revocation.** Run:
  ```bash
  source .verify-artifacts/<run-id>/instance.env
  NORTHSIDE_SUBJECT="$(curl -fsS -H "Authorization: Bearer dev-brandt" "http://127.0.0.1:$CORE_PORT/v1/patients" \
    | node -e 'const d = JSON.parse(require("node:fs").readFileSync(0,"utf8")); console.log(d.patients.find(p => p.displayName === "Maya Lindqvist")?.subject ?? "");')"
  CHART_JSON="$(curl -fsS -H "Authorization: Bearer dev-brandt" "http://127.0.0.1:$CORE_PORT/v1/patients/$NORTHSIDE_SUBJECT/chart")"
  echo "$CHART_JSON"
  ALLERGY_VERSION_ID="$(node -e 'const d = JSON.parse(process.argv[1]); console.log(d.received.find(r => r.category === "allergies")?.versionId ?? "");' "$CHART_JSON")"
  echo "NORTHSIDE_SUBJECT=$NORTHSIDE_SUBJECT ALLERGY_VERSION_ID=$ALLERGY_VERSION_ID"
  ```
  Assert HTTP `200`, `grants[0].status === "active"`, `grants[0].deliveredCount === 2`, `"Penicillin"` does **not** appear anywhere in `CHART_JSON` (metadata-only listing), and save `NORTHSIDE_SUBJECT` and `ALLERGY_VERSION_ID` for [Grant revocation and audit trail](./grant-revocation-and-audit-trail.md).
- **Proof.** Save `approval-warning.png` + `approval-warning.aria.txt` (from `patientTabId`), `received-opened.png` + `received-opened.aria.txt` (from `clinicianTabId`), and `chart-api.txt` under `.verify-artifacts/cross-clinic-discovery-and-consent-grant/<run-id>/`.

- **Refused delivery (automated).** Run `pnpm test services/core/src/test/refused-delivery.test.ts apps/patient-mobile/src/screens/ActivityScreen.test.tsx apps/patient-mobile/src/WalletContext.sync.test.tsx`. The first file replaces the phone and links it to a second Northside chart, so Northside refuses the allergy its first chart already holds. It checks the 5-minute wait and every way to skip it: explicit sync, explicit delivery, re-link, new grant, reopened wallet and a clock set back. The other two check the `Activity` text for each reason and that `Sync now` offers refused records again.

## Gotchas

- A record the clinic refused is not uploaded again by the 15-second auto-sync for 5 minutes. After clearing the cause of a refusal, `click` `"Sync now"` instead of waiting. For a second chart at the same clinic, `Activity` reads `The clinic could not add records you shared because it already holds them in another chart. It may have two charts for you. Ask the clinic to check.`
- The pregnancy safety warning requires **both** a `Medications` record being shared **and** an unshared `Pregnancy` record held from another clinic. If either record was omitted in Feature 2, the warning will not render — report a failure and do not skip the warning check.
- After the 15-second auto-sync pulls a pending request, the `Requests` tab renders a badge (`accessibilityLabel="1 pending"`), changing the tab's accessible name from `"Requests"` to include the pending count. Match the `tab` starting with `"Requests"` in the fresh snapshot.
- `PatientChart` lists received records without clinical content; listing does not count as opening. **Never** `curl /v1/received/<medications-version-id>` before running Feature 5, or that medication will be recorded as opened (sealed on revocation instead of deleted).
- Opened content auto-clears after 5 minutes (`OPENED_TTL_MS`), on `Hide`, when switching to another patient or closing the chart tab, and on lock or sign-out. Switching sections within the same chart keeps it.
