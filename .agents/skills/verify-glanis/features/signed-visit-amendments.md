# Signed visit amendments

Signed visits stay immutable. A physician supplements them with attributed addenda from the chart's `Visits` section. They amend published records from `Record`: sign a corrected version (conditions, medications, allergies), mark a record entered in error, or retract a misfiled visit as the wrong patient. Every amendment reaches the linked Patient App on the next sync.

## Sub-features

- `visits-section` is the chart tab `Visits` (`?section=visits`). It lists `Visit history` with status badges and `Open visit`.
- `addendum` appends an attributed, timestamped addendum. It publishes as a new `Encounter notes` record `Addendum — visit of <date>`.
- `correct` signs a corrected version, optionally with a corrected code, structured fields and sensitivity labels. The `Record` tab then lists only the current version; `Show history` reveals the old row badged `Previous version`. The wallet keeps only the new title.
- `entered-in-error` marks the latest version `Entered in error` and removes it from the wallet.
- `wrong-patient` retracts the visit note and every record created or updated during the visit, including addenda. The chart and wallet empty for that visit, the visit shows `Retracted · wrong patient`, and `GET /v1/encounters/:id` returns `404`.

## How to get to it (user POV)

- Physician → open the patient chart → tab `Visits` → `Open visit` on a `Signed` row → `New addendum` → `Add addendum`.
- Physician → chart tab `Record` → `Correct or retract` (conditions, medications, allergies) or `Retract` (everything else) on a row → `Amendment` select → `Reason` → `Sign correction` / `Confirm retraction`.

## Driving it with the T3 preview and curl

Preconditions:

- [Encounter rooming, documentation and signing](./encounter-rooming-documentation-and-signing.md) signed `Noor Haddad`'s visit, which published 6 records, and her wallet synced them.
- `clinicianTabId` is signed in as `Dr. Lucas Brandt`.

- **Reopen the visit from the chart.** Open Noor's chart (from the encounter's `Open chart` link, or `Patients` › `role=link[name=/^Noor Haddad/]`), then `click` tab `role=tab[name=/^Visits/]`. `Visit history` lists one row per visit with the type (`Follow-up visit`), `<date> · Dr. Lucas Brandt` and a `Signed` or `Arrived` badge as separate elements. `click` `li:has-text("Signed") >> role=link[name="Open visit"]` and `preview_wait_for` `text: "New addendum"`.
- **Add an addendum.** `type` `clear: true` `text: "Patient reports improvement after hydration."` on textbox `"New addendum"`, `click` button `"Add addendum"`, and `preview_wait_for` `text: "Dr. Lucas Brandt (physician),"`. The `Addenda` list shows it with author and time, and the signed note above is unchanged.
- **Correct a problem.** `click` link `"Open chart"` (Noor's chart tab is already open from the previous step, so it returns to its last section, `Visits`, not `Summary`), then tab `role=tab[name=/^Record/]` (badge `7`). `click` `role=row[name=/Tension-type headache/] >> role=button[name="Correct or retract"]`. The form reads `Amend Tension-type headache` with `Amendment` = `Sign a corrected version`. `type` `clear: true` `text: "Tension-type headache, episodic"` on textbox `"Title"` and `text: "More specific wording"` on textbox `"Reason"`, then `click` button `"Sign correction"`. `preview_wait_for` `text: "Show history (1)"`: the default view lists only the new row, `Tension-type headache, episodic · active` with `ICD-10 G44.2`. `click` checkbox `role=checkbox[name=/^Show history/]` and `preview_wait_for` `text: "Previous version"`: the old row is badged `Previous version` with no amend button. Leave history on for the next step.
- **Mark it entered in error.** `click` `role=row[name=/Tension-type headache, episodic/] >> role=button[name="Correct or retract"]`, `select` `values: ["Entered in error"]` on combobox `"Amendment"`, `type` a `Reason`, and `click` button `"Confirm retraction"`. `preview_wait_for` `locator: 'role=row[name=/Tension-type headache, episodic/] >> text=Entered in error'` (a bare `text: "Entered in error"` already matches the `Amendment` option; the row shows because history is on; unchecking `Show history` hides both condition versions, and the `Record` tab badge counts only current entries).
- **Wallet follows.** On `patientTabId`, `click` `"Sync now"` and `preview_wait_for` `text: "Patient reports improvement after hydration."`. An earlier automatic sync may already show the addendum, so confirm the retraction itself: `preview_evaluate` `/CONDITIONS/i.test(document.body.innerText)` must be `false` (if it is `true`, click `Sync now` again). The `CONDITIONS` section is gone from `Records` and `Tension-type headache, episodic` appears nowhere. The visit note, vitals, allergy statement, care plan items and addendum stay. The original diagnosis text still shows inside the visit note body, so do not assert on `Tension-type headache` alone.
- **Retract the visit as wrong patient.** On `clinicianTabId`, `click` `role=row[name=/Visit note — Follow-up visit/] >> role=button[name="Retract"]` (`Entered in error` is preselected for encounter notes), then `select` `values: ["Wrong patient · retract all versions"]` on combobox `"Amendment"`. Both notices appear (`Retracting the original visit note hides every record created or updated during the visit…` and `This also hides notes and addenda that reference the misfiled records…`). `type` a `Reason`, then `click` button `"Confirm retraction"`. `preview_wait_for` `text: "No signed-off entries."`: the `Record` table shows `Showing 0 of 0`. Tab `Visits` shows the visit with badge `Retracted · wrong patient` and no `Open visit` link.
- **Wallet removal and API refusal.** On `patientTabId`, `click` `"Sync now"` and `preview_wait_for` `text: "No records yet"`. Then:
  ```bash
  curl -sS -w '\nHTTP %{http_code}\n' -H "Authorization: Bearer dev-brandt" "http://127.0.0.1:$CORE_PORT/v1/encounters/<encounterId>"
  curl -sS -w '\nHTTP %{http_code}\n' -H "Authorization: Bearer dev-brandt" "http://127.0.0.1:$CORE_PORT/v1/patients/<subject>/chart"
  ```
  Expect `404` with `"message":"Visit retracted as wrong patient not found"`, then `200` with `"records":[]` and `recordStatuses` listing the entered-in-error and wrong-patient retractions.
- **Proof.** Save `addendum.png` + `.aria.txt`, `corrected.png` + `.aria.txt` (the `Previous version` row), `wallet-after-error.png` + `.aria.txt`, `retracted.png` + `.aria.txt` (the `Visits` badge), `wallet-empty.png` + `.aria.txt`, and `api.txt` under `.verify-artifacts/signed-visit-amendments/<run-id>/`.

## Gotchas

- `Correct or retract` appears only for `conditions`, `medications` and `allergies`. Other categories offer only `Retract`. Only physicians see either button, and never on a `Previous version` row.
- The correction form has its own `Sensitivity labels for the corrected version` group. Adding a label shows `Labels added now protect future sharing only. Copies already shared are not recalled.`
- A wrong-patient retraction removes the records from the linked wallet on its next sync. It cannot recall copies already shared outside the clinic (grants delivered to other organizations), so never claim it does.
- Retraction is scoped to records the visit created or updated. Independent records from other visits survive, as do records signed outside an encounter.
- A wrong-patient retraction ends the recipe chain for that visit: `Open visit` disappears and the encounter returns `404`. Run it last.
- The addendum text field is labelled `New addendum` and has no `name` attribute. Use the textbox role locator.
- The `Record` tab badge counts current entries only: `7` after the addendum, still `7` after the correction (the superseded version is history), and `6` after entered in error.
