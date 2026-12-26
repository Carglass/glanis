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
- In the chart's `Notes` section, choose `Category`, fill `Title` and optional `Details`, optionally check `Sensitivity labels`; the draft autosaves. Choose `Sign off` to sign it.
- Under `Saved drafts`, choose `Sign off` on a draft row.

## Driving it with the T3 preview and curl

Preconditions:

- `scripts/doctor.sh <run-id>` passes.
- `clinicianTabId` is open on `$CLINICIAN_PORT`. If continuing from [Clinician sign-in and patient registration](./clinician-sign-in-and-patient-registration.md) (which ended at Northside Hospital), sign out first; otherwise ensure `Maya Lindqvist` (`1988-04-12`) is registered at `Harbor Family Clinic`.

- **Select Maya's chart at Harbor Family Clinic.** If signed into another account, `click` button `"Sign out"` and `preview_wait_for` `text: "Clinician sign-in"`. Sign in via button `"Dr. Amara Okafor physician · Harbor Family Clinic"`, `preview_wait_for` `text: "Patients"`, take a fresh `preview_snapshot`, and `click` link `role=link[name=/^Maya Lindqvist/]` in the sidebar (its full name is `Maya Lindqvist <birth date> · MRN <mrn> · not linked`) (or register Maya first if running standalone). `preview_wait_for` `text: "Born"`, then `click` tab `"Notes"` (or open the chart at `?section=notes`). `preview_wait_for` `text: "drafts save automatically"`.
- **Create and sign off an allergy.** Take a fresh `preview_snapshot`. Use `preview_act` `select` `values: ["Allergies and intolerances"]` on combobox `"Category"`, `type` `clear: true` `text: "Penicillin — anaphylaxis"` on textbox `"Title"`, and `type` `clear: true` `text: "Confirmed childhood reaction"` on textbox `"Details"`. `preview_wait_for` `text: "Saved "`: the draft autosaved (`curl .../chart` lists it under `drafts`). Capture draft proof, then `click` button `"Sign off"` and `preview_wait_for` `text: "drafts save automatically"`. `click` the tab whose name starts with `Record` (`role=tab[name=/^Record/]`; it now reads `Record1`) and confirm the records table shows `Penicillin — anaphylaxis` and `Confirmed childhood reaction` with no sensitivity badges.
- **Create and sign off a medication.** `click` the tab whose name starts with `Notes` (the composer lives only there; the `Record` tab has its own `Category` filter combobox), take a fresh snapshot, `select` `values: ["Medications"]` on combobox `"Category"`, `type` `clear: true` `text: "Sertraline 50 mg daily"` on textbox `"Title"`, `preview_wait_for` `text: "Saved "` (autosave), snapshot and `click` button `"Sign off"`, then `preview_wait_for` `text: "drafts save automatically"` (the composer resets). check the `Record` tab and confirm `Sertraline 50 mg daily` appears in `Record`.
- **Create and sign off a sensitive condition.** Back on the `Notes` tab, take a fresh snapshot, `select` `values: ["Conditions"]` on combobox `"Category"`, `type` `clear: true` `text: "Generalized anxiety disorder"` on textbox `"Title"`, check checkbox `"Mental health"` inside group `"Sensitivity labels"`, `preview_wait_for` `text: "Saved "` (autosave), snapshot and `click` button `"Sign off"`, then `preview_wait_for` `text: "drafts save automatically"` (the composer resets). check the `Record` tab and confirm via snapshot that `Generalized anxiety disorder` appears in `Record` with badge `Mental health`.
- **Create and sign off an encounter note.** Back on the `Notes` tab, take a fresh snapshot, `select` `values: ["Encounter notes"]` on combobox `"Category"`, `type` `clear: true` `text: "Follow-up visit note"` on textbox `"Title"`, `preview_wait_for` `text: "Saved "` (autosave), snapshot and `click` button `"Sign off"`, then `preview_wait_for` `text: "drafts save automatically"` (the composer resets). check the `Record` tab and confirm `Follow-up visit note` appears in `Record`.
- **Verify automatic Pregnancy labeling.** Back on the `Notes` tab, take a fresh snapshot, `select` `values: ["Pregnancy"]` on combobox `"Category"`, `type` `clear: true` `text: "Pregnant, 12 weeks"` on textbox `"Title"` (leave all `Sensitivity labels` checkboxes unchecked), `preview_wait_for` `text: "Saved "` (autosave), snapshot and `click` button `"Sign off"`, then `preview_wait_for` `text: "drafts save automatically"` (the composer resets). check the `Record` tab (records render newest-first), and confirm via snapshot that `Pregnant, 12 weeks` appears at the top of `Record` with the automatic `Sexual & reproductive health` badge.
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

- **Never wait on `"Mental health"`, `"Sexual & reproductive health"`, or `"Signed off"`**: the label strings are permanently rendered in the composer and `"Signed off"` is a table header. The `Record` table sorts newest first by default (`?sort=` changes it) and is virtualized: only rows near the viewport are in the DOM, so read the footer (`Showing N of M`) for counts.
- Drafts autosave (debounced ~0.8 s) once `Title` is non-empty; `Sign off` stays disabled while `Title` is empty and saves the latest edit before signing off.
- Checking a sensitivity label in the `Notes` composer targets checkboxes inside group `"Sensitivity labels"` (six labels: `Mental health`, `Sexual & reproductive health`, `HIV / STI`, `Substance use`, `Genetic`, `Violence / abuse`). The `Access & link` request form has a second group with the same names (`Sensitive scopes, if clinically relevant`); scope locators by group, e.g. `role=group[name="Sensitivity labels"] >> role=checkbox[name="Mental health"]`.
- `Category` in the composer lists all 15 categories and defaults to `Conditions`. Other saved drafts appear under `Saved drafts`; the draft open in the composer is not listed there.
- Section tabs gain count badges (`Record1`, `Notes1`), so an exact-name tab locator stops matching; use a prefix regex. The `Record` badge counts current entries only (no superseded or entered-in-error versions).
- The chart opens on `Summary` (allergies, problems, medications, latest vitals, results, visits, shared history).
- For `Conditions`, `Allergies and intolerances`, `Medications` and `Procedures`, the composer shows a `Structured entry` group with a `Code` combobox. This recipe types titles only, so those entries are recorded uncoded and show an `Uncoded` badge in `Record`. That badge is not a sensitivity label. Picking a code fills an empty `Title`; [Structured clinical record](./structured-clinical-record.md) covers coded entry.
- Signed-off records are immutable: database triggers reject edits or deletions.
- Calling `GET /v1/patients/:subject/chart` writes one `chart-viewed` entry to Harbor's audit log. The response carries the `Summary` data as `summary`; only the visit page calls `GET /v1/patients/:subject/clinical-summary`, which writes its own entry with `details.view` = `clinical-summary`.
