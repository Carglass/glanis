# Grant revocation and audit trail

Grant revocation and audit trail let a patient immediately revoke an active sharing grant from their app, sealing records the clinic already opened while deleting unopened ones, blocking further clinical reads, and recording every step in the verifiable audit log.

## Sub-features

- `grant-revoke` revokes an active grant from the Patient App `Sharing` tab via `Stop sharing`.
- `retention-seal-and-delete` reports sealed (previously opened) vs. deleted (never opened) counts on the revoked grant card.
- `clinic-access-blocked` removes revoked records from the clinic's `Received records` list and returns HTTP `404` on `/v1/received/:versionId`.
- `audit-activity-feed` displays the full access and revocation timeline with a signed audit checkpoint in the Patient App `Activity` tab.

## How to get to it (user POV)

- In the Patient App, choose the `Sharing` tab and choose `Stop sharing` on an active grant card.
- Choose the `Activity` tab in the Patient App to inspect logged events and signed audit checkpoints.
- In Clinician Workspace at the previously granted clinic, choose `Refresh` on the patient's chart.

## Driving it with the T3 preview and curl

Preconditions:

- `scripts/doctor.sh <run-id>` passes.
- [Cross-clinic discovery and consent grant](./cross-clinic-discovery-and-consent-grant.md) has completed in the same run: `Northside Hospital` has an active grant with 2 delivered records, `Allergies and intolerances` was opened (`Penicillin — anaphylaxis`), and `Medications` remained unopened.

- **Revoke the grant in the Patient App.** On `patientTabId`, take a fresh `preview_snapshot`, `click` tab `"Sharing"`, and `preview_wait_for` `text: "Sharing"`. Confirm the `Northside Hospital` card shows badge `Sharing`, `2 records delivered`, and button `Stop sharing`. Take a fresh snapshot and `click` button `"Stop sharing"`. `preview_wait_for` `text: "Revoked"`.
- **Verify sealed vs. deleted retention counts.** On `patientTabId`, `click` button `"Sync now"` and `preview_wait_for` `text: "1 sealed"`. The `Northside Hospital` card shows badge `Revoked` and `2 records delivered · 1 sealed · 1 deleted`, and the `Stop sharing` button is gone.
- **Verify clinic UI and API refusal.** On `clinicianTabId` (signed in as `Dr. Lucas Brandt`, `Northside Hospital`), `click` button `"Refresh"`. `preview_wait_for` `text: "Grant revoked"`. `Received records` disappears completely from `Shared by the patient`. Confirm via `curl -sS -w '\nHTTP %{http_code}\n' -H "Authorization: Bearer dev-brandt" "http://127.0.0.1:$CORE_PORT/v1/received/$ALLERGY_VERSION_ID"` returning HTTP `404`.
- **Verify patient audit activity feed.** On `patientTabId`, take a fresh snapshot, `click` tab `"Activity"`, and `preview_wait_for` `text: "Your revocation took effect"`. Verify the feed shows `Northside Hospital: signed audit checkpoint #<N> kept on this device` and events including `A clinician opened a record you shared`, `Your revocation took effect`, `A record was sealed (kept only for legal retention)`, and `A record was deleted`.
- **Proof.** Save `sharing-revoked.png` + `sharing-revoked.aria.txt`, `activity-audit.png` + `activity-audit.aria.txt` (from `patientTabId`), `clinician-revoked.png` + `clinician-revoked.aria.txt` (from `clinicianTabId`), and `api-404.txt` under `.verify-artifacts/grant-revocation-and-audit-trail/<run-id>/`.

## Gotchas

- If both delivered records were opened before revoking, the card will show `2 sealed` and `0 deleted` (omitting `deleted`). Keep at least one record unopened if you need to prove both retention branches in one run.
- After clicking `Stop sharing`, sync (`Sync now`) pulls the resulting `record-sealed` and `record-deleted` audit events so the `Activity` tab and sealed/deleted counts reflect the node's confirmed retention actions.
- Revocation is irreversible for that grant ID; re-sharing requires a new access request and grant.
