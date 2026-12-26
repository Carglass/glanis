# Grant revocation and audit trail

Grant revocation and audit trail let a patient revoke an active sharing grant from their app, sealing records the clinic already opened while deleting unopened ones once the clinic node acknowledges the revocation, blocking further clinical reads, and recording every step in the verifiable audit log.

## Sub-features

- `status-after-revocation` applies a signed withdrawal to a former recipient independently of grant status.
- `grant-revoke` revokes an active grant from the Patient App `Sharing` tab via `Stop sharing`.
- `retention-seal-and-delete` reports sealed (previously opened) vs. deleted (never opened) counts on the revoked grant card.
- `clinic-access-blocked` removes revoked records from the clinic's `Received records` list and returns HTTP `404` on `/v1/received/:versionId`.
- `audit-activity-feed` displays the full access and revocation timeline with a signed audit checkpoint in the Patient App `Activity` tab.

## How to get to it (user POV)

- In the Patient App, choose the `Sharing` tab and choose `Stop sharing` on an active grant card.
- Choose the `Activity` tab in the Patient App (and `Sync` if needed) to inspect logged events and signed audit checkpoints.
- In Clinician Workspace at the previously granted clinic, choose `Refresh` on the patient's chart.

## Driving it with the T3 preview and curl

Preconditions:

- `scripts/doctor.sh <run-id>` passes.
- [Cross-clinic discovery and consent grant](./cross-clinic-discovery-and-consent-grant.md) has completed in the same run: `Northside Hospital` has an active grant with 2 delivered records, `Allergies and intolerances` was opened (`Penicillin — anaphylaxis`), `Medications` remained unopened, and `$ALLERGY_VERSION_ID` was captured from the pre-revocation chart metadata response.

- **Revoke the grant in the Patient App.** On `patientTabId`, take a fresh `preview_snapshot`, `click` tab `"Sharing"`, and `preview_wait_for` `text: "Stop sharing"`. Confirm the `Northside Hospital` card shows badge `Sharing`, `2 records delivered`, and button `Stop sharing`. Take a fresh snapshot and `click` button `"Stop sharing"`. `preview_wait_for` `text: "Revoked"`.
- **Verify sealed vs. deleted retention counts.** On `patientTabId`, `preview_wait_for` `text: "1 sealed"`. Take a fresh snapshot and confirm the `Northside Hospital` card shows badge `Revoked` and `2 records delivered · 1 sealed · 1 deleted`, and the `Stop sharing` button is gone.
- **Verify clinic UI and API refusal.** On `clinicianTabId` (signed in as `Dr. Lucas Brandt`, `Northside Hospital`), make sure the tab whose name starts with `Shared with us` is selected (`Grant revoked` renders only there), then `click` button `"Refresh"`. `preview_wait_for` `text: "Grant revoked"`. Confirm the `Shared with us` section's `Received records` table is empty (`No records delivered yet.`). Verify API refusal against the `$ALLERGY_VERSION_ID` captured in Feature 4:
  ```bash
  source .verify-artifacts/<run-id>/instance.env
  curl -sS -w '\nHTTP %{http_code}\n' \
    -H "Authorization: Bearer dev-brandt" \
    "http://127.0.0.1:$CORE_PORT/v1/received/$ALLERGY_VERSION_ID"
  ```
  Assert HTTP `404` with body `{"_tag":"NotFound","code":"not_found","message":"Received record not found"}`.
- **Verify patient audit activity feed.** On `patientTabId`, take a fresh snapshot, `click` button `"Sync now"`, then `click` tab `"Activity"`, and `preview_wait_for` `text: "Your revocation took effect"`. Verify the feed shows `Northside Hospital: signed audit checkpoint #<N> kept on this device` (plus a `Harbor Family Clinic` checkpoint line) and events including `A clinician viewed your record at this clinic` (one each time a chart is opened or refreshed, on `Summary` or any other section, and one per visit page read, plus one for the `clinical-summary` that page loads), `A clinician opened a record you shared`, `Your revocation took effect`, `A record was sealed (kept only for legal retention)`, and `A record was deleted`.
- **Proof.** Save `sharing-revoked.png` + `sharing-revoked.aria.txt`, `activity-audit.png` + `activity-audit.aria.txt` (from `patientTabId`), `clinician-revoked.png` + `clinician-revoked.aria.txt` (from `clinicianTabId`), and `api-404.txt` under `.verify-artifacts/grant-revocation-and-audit-trail/<run-id>/`.

- **Automated coverage.** Run `pnpm test services/core/src/test/core.test.ts -t "signed status notices"` and `pnpm test services/core/src/test/foundation.e2e.test.ts` from the repository root. Run the second file whole: its steps share state, so filtering to the revocation step with `-t` fails.

- **After revocation.** Use the pre-revocation `CHART_JSON`, `NORTHSIDE_SUBJECT` and `ALLERGY_VERSION_ID` from the linked grant recipe. Retract the opened allergy at Harbor and sign a different allergy so the category stays discoverable.

  ```bash
  base="http://127.0.0.1:$CORE_PORT/v1"
  harbor() { curl -fsS -H 'Authorization: Bearer dev-okafor' -H 'Content-Type: application/json' "$@"; }
  record=$(jq -er --arg v "$ALLERGY_VERSION_ID" '.received[] | select(.versionId==$v) | .recordId' <<<"$CHART_JSON")
  subject=$(harbor "$base/patients" | jq -er '.patients[] | select(.displayName=="Maya Lindqvist") | .subject')
  harbor "$base/records/$record/retractions" -d '{"status":"retracted-wrong-patient","reason":"Test correction"}'
  draft=$(harbor "$base/patients/$subject/drafts" -d "$(jq -nc --arg id "$(node -p 'crypto.randomUUID()')" '{clientDraftId:$id,"category":"allergies","labels":[],"content":{"title":"New independent allergy"}}')")
  new=$(harbor "$base/drafts/$(jq -er .id <<<"$draft")/sign-off" -d "$(jq -c '{expectedRevision:.revision}' <<<"$draft")" | jq -er .header.body.versionId)
  ```

  On `patientTabId`, `click` button `Sync now` twice, each time using `preview_wait_for` for the button text to return to `Sync`. Click tab `Activity`. A fresh `preview_snapshot` should contain exactly one `A clinic received a correction to a shared record` for Northside. Request a fresh grant from Northside.

  ```bash
  northside() { curl -fsS -H 'Authorization: Bearer dev-brandt' -H 'Content-Type: application/json' "$@"; }
  northside "$base/patients/$NORTHSIDE_SUBJECT/access-requests" -d '{"categories":["allergies"],"sensitivityScopes":[],"purpose":{"code":"continuity-of-care","text":"Review"},"requestedDurationDays":30}'
  ```

  On `patientTabId`, `click` `Sync now`, tab `Requests`, `Review`, then `Share`. Click tab `Sharing` and wait for `1 record delivered` on the active grant. On `clinicianTabId` at Northside, `click` `Refresh` and verify only the new allergy appears under `Shared with us`.

  ```bash
  northside "$base/patients/$NORTHSIDE_SUBJECT/chart" | jq -e --arg v "$new" '[.received[].versionId] == [$v]'
  ```

## Gotchas

- **Never wait on `text: "Sharing"`** after clicking the `Sharing` tab — `"Sharing"` is always rendered in the persistent bottom tab bar. Wait on `text: "Stop sharing"`.
- Capture `$ALLERGY_VERSION_ID` from Feature 4's metadata-only chart response **before** clicking `Stop sharing`: after revocation, Northside's `/v1/patients/:subject/chart` returns `received: []`.
- If the clinic node is temporarily unreachable when revoking, the card shows `Stopped here — clinic not yet confirmed` until a later sync delivers the revocation to the clinic; clinic-side sealing/deletion takes effect once acknowledged.
- When the clinic node is reachable, `1 sealed · 1 deleted` populates immediately from the `POST /v1/revocations` response; clicking `Sync now` pulls the corresponding `record-sealed` and `record-deleted` events into `Activity`.
- If both delivered records were opened before revoking, the card shows `2 sealed` and omits `deleted`. Keep `Medications` unopened to verify both retention paths.
