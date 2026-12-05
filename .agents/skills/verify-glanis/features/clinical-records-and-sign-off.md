# Clinical records and sign-off

Clinical records and sign-off let a clinician compose draft entries in a patient's chart across health categories with optional sensitivity labels, then sign them off into immutable, organization-signed clinical records.

## Sub-features

- `draft-create` creates a draft entry with category, title, optional details, and optional sensitivity labels.
- `draft-sign-off` signs off a draft, removing it from `Drafts` and appending an immutable version to `Record`.
- `label-manual` applies clinician-selected sensitivity labels (e.g. `Mental health`) to a signed-off record.
- `label-auto-pregnancy` automatically applies `Sexual & reproductive health` when signing off a `Pregnancy` entry even without checking the label manually.
- `categories-foundation-set` signs off the five-category baseline (`Allergies and intolerances`, `Medications`, `Conditions`, `Encounter notes`, `Pregnancy`) needed for downstream discovery and consent journeys.

## How to get to it (user POV)

- Sign into Clinician Workspace as `Dr. Amara Okafor` (`Harbor Family Clinic`) and open a patient's chart from the sidebar.
- In the `New entry` card, choose `Category`, fill `Title` and optional `Details`, optionally check `Sensitivity labels`, and choose `Save draft`.
- Under `Drafts`, choose `Sign off` on a draft row.

## Driving it with the T3 preview and curl

Preconditions:

- `scripts/doctor.sh <run-id>` passes.
- `clinicianTabId` is open on `$CLINICIAN_PORT`. If continuing from [Clinician sign-in and patient registration](./clinician-sign-in-and-patient-registration.md) (which ended at Northside Hospital), sign out first; otherwise ensure `Maya Lindqvist` (`1988-04-12`) is registered at `Harbor Family Clinic`.

- **Select Maya's chart at Harbor Family Clinic.** If signed into another account, `click` button `"Sign out"` and `preview_wait_for` `text: "Clinician sign-in"`. Sign in via button `"Dr. Amara Okafor Harbor Family Clinic"`, `preview_wait_for` `text: "Patients"`, take a fresh `preview_snapshot`, and `click` button `"Maya Lindqvist 1988-04-12 · not linked"` in the sidebar (or register Maya first if running standalone). `preview_wait_for` `text: "New entry"`.
- **Create and sign off an allergy.** Take a fresh `preview_snapshot`. Use `preview_act` `select` `values: ["Allergies and intolerances"]` on combobox `"Category"`, `type` `clear: true` `text: "Penicillin — anaphylaxis"` on textbox `"Title"`, and `type` `clear: true` `text: "Confirmed childhood reaction"` on textbox `"Details"`. Snapshot again and `click` button `"Save draft"`. `preview_wait_for` `text: "Sign off"`. Confirm the `Drafts` list shows `Penicillin — anaphylaxis` with a `Sign off` button, and capture draft proof before signing off. Snapshot again and `click` button `"Sign off"`. `preview_wait_for` `selector: ".record"` and confirm via snapshot that `Drafts` disappeared and `Record` shows `Penicillin — anaphylaxis` and `Confirmed childhood reaction` with no sensitivity badges.
- **Create and sign off a medication.** Take a fresh snapshot, `select` `values: ["Medications"]` on combobox `"Category"`, `type` `clear: true` `text: "Sertraline 50 mg daily"` on textbox `"Title"`, snapshot and `click` button `"Save draft"`. `preview_wait_for` `text: "Sign off"`, snapshot and `click` button `"Sign off"`. `preview_wait_for` `selector: ".record:nth-of-type(2)"` and confirm `Sertraline 50 mg daily` appears in `Record`.
- **Create and sign off a sensitive condition.** Take a fresh snapshot, `select` `values: ["Conditions"]` on combobox `"Category"`, `type` `clear: true` `text: "Generalized anxiety disorder"` on textbox `"Title"`, check checkbox `"Mental health"` inside group `"Sensitivity labels"`, snapshot and `click` button `"Save draft"`. `preview_wait_for` `text: "Sign off"`, snapshot and `click` button `"Sign off"`. `preview_wait_for` `selector: ".record .badge.warn"` and confirm via snapshot that `Generalized anxiety disorder` appears in `Record` with badge `Mental health`.
- **Create and sign off an encounter note.** Take a fresh snapshot, `select` `values: ["Encounter notes"]` on combobox `"Category"`, `type` `clear: true` `text: "Follow-up visit note"` on textbox `"Title"`, snapshot and `click` button `"Save draft"`. `preview_wait_for` `text: "Sign off"`, snapshot and `click` button `"Sign off"`. `preview_wait_for` `selector: ".record:nth-of-type(4)"` and confirm `Follow-up visit note` appears in `Record`.
- **Verify automatic Pregnancy labeling.** Take a fresh snapshot, `select` `values: ["Pregnancy"]` on combobox `"Category"`, `type` `clear: true` `text: "Pregnant, 12 weeks"` on textbox `"Title"` (leave all `Sensitivity labels` checkboxes unchecked), snapshot and `click` button `"Save draft"`. `preview_wait_for` `text: "Sign off"`, snapshot and `click` button `"Sign off"`. `preview_wait_for` `selector: ".record:nth-of-type(5)"` and `selector: ".record:nth-of-type(1) .badge.warn"` (records render newest-first), and confirm via snapshot that `Pregnant, 12 weeks` appears at the top of `Record` with the automatic `Sexual & reproductive health` badge.
- **Verify API persistence.** Extract Maya's Harbor subject and inspect her chart:
  ```bash
  source .verify-artifacts/<run-id>/instance.env
  HARBOR_SUBJECT="$(curl -fsS -H "Authorization: Bearer dev-okafor" "http://127.0.0.1:$CORE_PORT/v1/patients" \
    | node -e 'const d = JSON.parse(require("node:fs").readFileSync(0,"utf8")); console.log(d.patients.find(p => p.displayName === "Maya Lindqvist")?.subject ?? "");')"
  curl -sS -w '\nHTTP %{http_code}\n' -H "Authorization: Bearer dev-okafor" "http://127.0.0.1:$CORE_PORT/v1/patients/$HARBOR_SUBJECT/chart"
  ```
  Assert HTTP `200`, `drafts` is `[]`, `records` has length `5`, `Generalized anxiety disorder` has `"labels":["mental-health"]`, and `Pregnant, 12 weeks` has `"labels":["sexual-reproductive-health"]`.
- **Proof.** Save `draft.png` + `draft.aria.txt` (while the allergy draft is visible) and `signed-off.png` + `signed-off.aria.txt` (after all 5 entries are signed off) plus `chart-api.txt` under `.verify-artifacts/clinical-records-and-sign-off/<run-id>/`.

## Gotchas

- **Never wait on `"Drafts"`, `"Mental health"`, `"Sexual & reproductive health"`, or `"Signed off"`** after the first record: `"Drafts"` is CSS-uppercased to `DRAFTS` (wait on `"Sign off"` instead), the sensitivity label strings are permanently rendered in `New entry`, and `"Signed off"` is already rendered on earlier records. `Record` renders newest-first, so wait on `.record:nth-of-type(N)` and `.record:nth-of-type(1) .badge.warn` and confirm in a fresh snapshot.
- `Save draft` stays disabled while `Title` is empty.
- Checking a sensitivity label in `New entry` targets checkboxes inside group `"Sensitivity labels"`; once the patient is linked, a second label fieldset (`Sensitive scopes, if clinically relevant`) also appears in `Request access` — disambiguate by parent group in the accessibility tree.
- Signed-off records are immutable: database triggers reject edits or deletions.
- Calling `GET /v1/patients/:subject/chart` writes a `chart-viewed` entry to Harbor's audit log.
