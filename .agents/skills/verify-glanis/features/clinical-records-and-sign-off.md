# Clinical records and sign-off

Clinical records and sign-off let a clinician compose draft entries in a patient's chart with categories and sensitivity labels, then sign them off into immutable, organization-signed clinical records.

## Sub-features

- `draft-create` creates a draft entry with category, title, optional details, and optional sensitivity labels.
- `draft-sign-off` signs off a draft, removing it from `Drafts` and appending an immutable version to `Record`.
- `label-manual` applies clinician-selected sensitivity labels (e.g. `Mental health`) to a signed-off record.
- `label-auto-pregnancy` automatically applies `Sexual & reproductive health` when signing off a `Pregnancy` entry even without checking the label manually.

## How to get to it (user POV)

- Open a patient's chart from the Clinician Workspace sidebar.
- In the `New entry` card, choose `Category`, fill `Title` and optional `Details`, optionally check `Sensitivity labels`, and choose `Save draft`.
- Under `Drafts`, choose `Sign off` on a draft row.

## Driving it with the T3 preview and curl

Preconditions:

- `scripts/doctor.sh <run-id>` passes.
- `clinicianTabId` is signed in as `Dr. Amara Okafor` (`Harbor Family Clinic`) with patient `Maya Lindqvist` registered and selected (see [Clinician sign-in and patient registration](./clinician-sign-in-and-patient-registration.md)).

- **Create and sign off an allergy.** Take a fresh `preview_snapshot`. Use `preview_act` `select` `values: ["Allergies and intolerances"]` on combobox `"Category"`, `type` `clear: true` `text: "Penicillin — anaphylaxis"` on textbox `"Title"`, and `type` `clear: true` `text: "Confirmed childhood reaction"` on textbox `"Details"`. Take a fresh snapshot and `click` button `"Save draft"`. `preview_wait_for` `text: "Drafts"`. Confirm the `Drafts` list shows `Penicillin — anaphylaxis` with a `Sign off` button. Capture draft proof before signing off.
- **Sign off the allergy draft.** Take a fresh snapshot and `click` button `"Sign off"`. `preview_wait_for` `text: "Signed off"`. The `Drafts` section disappears and `Record` shows `Allergies and intolerances`, `Penicillin — anaphylaxis`, and `Confirmed childhood reaction` with no sensitivity badges.
- **Create and sign off a sensitive condition.** Take a fresh snapshot, `select` `values: ["Conditions"]` on combobox `"Category"`, `type` `clear: true` `text: "Generalized anxiety disorder"` on textbox `"Title"`, check checkbox `"Mental health"` under `Sensitivity labels`, and `click` button `"Save draft"`. `preview_wait_for` `text: "Drafts"`, then `click` button `"Sign off"`. `preview_wait_for` `text: "Mental health"`. The signed-off record displays the `Mental health` badge.
- **Verify automatic Pregnancy labeling.** Take a fresh snapshot, `select` `values: ["Pregnancy"]` on combobox `"Category"`, `type` `clear: true` `text: "Pregnant, 12 weeks"` on textbox `"Title"` (leave all `Sensitivity labels` checkboxes unchecked), `click` button `"Save draft"`, wait for `Drafts`, then `click` button `"Sign off"`. `preview_wait_for` `text: "Sexual & reproductive health"`. The signed-off `Pregnancy` record automatically carries the `Sexual & reproductive health` badge.
- **Verify API persistence.** Run `curl -sS -w '\nHTTP %{http_code}\n' -H "Authorization: Bearer dev-okafor" "http://127.0.0.1:$CORE_PORT/v1/patients"` to get Maya's `subject`, then `curl -sS -w '\nHTTP %{http_code}\n' -H "Authorization: Bearer dev-okafor" "http://127.0.0.1:$CORE_PORT/v1/patients/$SUBJECT/chart"`. HTTP `200`, `drafts` is `[]`, and `records` has 3 signed-off entries with `"labels":["sexual-reproductive-health"]` on the pregnancy entry.
- **Proof.** Save `draft.png` + `draft.aria.txt` (while a draft is visible) and `signed-off.png` + `signed-off.aria.txt` (after all 3 entries are signed off) plus `chart-api.txt` under `.verify-artifacts/clinical-records-and-sign-off/<run-id>/`.

## Gotchas

- `Save draft` stays disabled while `Title` is empty.
- Checking a sensitivity label in the `New entry` card targets checkboxes inside the `Sensitivity labels` fieldset; once the patient is linked, a second label fieldset (`Sensitive scopes, if clinically relevant`) also appears in `Request access` on the right column — disambiguate by parent fieldset in the accessibility tree.
- Signed-off records are immutable: the database triggers reject edits or deletions.
- Calling `GET /v1/patients/:subject/chart` writes a `chart-viewed` entry to the organization's audit log.
