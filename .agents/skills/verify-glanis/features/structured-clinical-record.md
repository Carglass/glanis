# Structured clinical record

Clinicians record conditions, allergies, medications, procedures, orders and results as coded, structured entries picked from a terminology search, with an explicit `Uncoded` escape hatch. Measurements are stored in metric at full precision and shown in the clinic's unit system (metric or US customary); the Patient App picks its own units per device. Coded entries suggest sensitivity labels that the clinician accepts per item. The chart opens on a `Summary` of current allergies, problems, medications, latest vitals, results (abnormal first) and visits, plus a consent notice over records shared from other organizations.

## Sub-features

- `clinic-units` lets the admin choose the clinic's terminology region and unit system (`Clinical coding and units` on `Clinical settings`).
- `us-vitals` takes rooming vitals in °F, in and lb and stores them as canonical metric (`temperatureC`, `heightCm`, `weightKg`).
- `coded-allergy` picks a substance from `Substance`, prefills its category and records type, category, criticality, reaction and severity.
- `coded-diagnosis` picks an ICD-10 diagnosis from `Find a diagnosis`, adds it to the problem list with an onset date, and offers a code-based label suggestion.
- `medication-start` picks a medication from `Start medication` and records dose, unit, route, frequency, PRN and instructions.
- `coded-order` picks a LOINC lab test from `Find a lab test`, an imaging study or referral (SNOMED CT) from `Find an imaging study` / `Find a referral`, or a medication for a prescription. An order outside the terminology is added through `Record “<text>” as Uncoded` and badged `Uncoded`. Each order takes its own sensitivity labels.
- `review-labels` badges each output on `Review & sign` with its labels; the visit note carries the union of item labels.
- `summary` shows the chart `Summary` cards with codes, criticality, dosage and vitals in the clinic's units. A No Known Allergies statement reads `No known allergies recorded here`; if the patient shared allergies from elsewhere, the card points to them below.
- `results-flagged` composes a `Results` note with coded observations and a reference range; out-of-range values show `High`/`Low` and lead `Recent results`.
- `history` keeps the `Record` tab on current versions with `Show history (N)` for superseded and entered-in-error rows.
- `date-validation` refuses clinical dates that are not `YYYY-MM-DD` or RFC 3339 date-times.
- `patient-units` switches the Patient App's `Units` between `Metric (°C, cm, kg)` and `US (°F, in, lb)`.
- `result-release` sends `Laboratory results` to the Patient App at once, unless a physician holds those of one patient, order or result for a stated reason. `Imaging` sign-offs follow the clinic's `Release imaging reports to the patient` setting.
- `external-report` files a laboratory's report under the laboratory's name, as `No review recorded`, adds the sensitivity labels of its order and those its codes suggest, moves its order to `resulted`, and holds one whose origin, patient or order is uncertain until a physician attaches or rejects it.
- `result-review` puts every unreviewed outside result on top of its chart and in the physician's `Results` list. A physician closes it with `Acknowledge and close review`. A correction or a cancellation by the laboratory asks again. An urgent one that waits longer than the clinic allows is for every physician.
- `result-follow-up` lets the physician sign a note to the patient and assign a follow-up in the same step as the acknowledgement. Staff record how they contact a patient without the app. A note about a value that has since changed is flagged to its author.
- `held-report` lets a physician read a report held for reconciliation under `Results` → `Open report`, then attach it to a patient's order or reject it.

## How to get to it (user POV)

- Admin: sign in as `Alex Chen admin · Northside Hospital` → `Clinical settings` → card `Clinical coding and units` (also `Release imaging reports to the patient`).
- Nurse: `Today's patients` → the patient → `Rooming` (vitals, `Substance`).
- Physician: `Start visit` → `Visit note` (`Find a diagnosis`, `Start medication`, `Add procedure`, `Find a lab test`) → `Review & sign`.
- Physician: chart → `Summary` (default), `Record` (`Show history`), `Notes` (category `Laboratory results` → `Structured entry`).
- Patient App: `Settings` → `Units`; `Records`.

## Driving it with the T3 preview and curl

Preconditions:

- A fresh run (`launch.sh <run-id>`, `wait-ready.sh <run-id>`). Northside starts on the default `eu` region and metric units. `clinicianTabId` shows `Clinician sign-in`.
- Seed a patient and walk-in from the shell (`source .verify-artifacts/<run-id>/instance.env` first):

  ```bash
  base="http://127.0.0.1:$CORE_PORT/v1"
  as() { local who=$1; shift; curl -fsS -H "Authorization: Bearer $who" -H 'Content-Type: application/json' "$@"; }
  subject=$(as dev-desk "$base/patients" -d '{"displayName":"Rosa Mendes","birthDate":"1969-07-02"}' | jq -er .subject)
  type=$(as dev-admin "$base/scheduling/appointment-types" \
    -d '{"name":"Chronic care review","active":true,"durationMinutes":20,"patientBookable":false,"noteTemplateId":null}' | jq -er .id)
  encounter=$(as dev-desk "$base/scheduling/walk-ins" -d "$(jq -nc --arg s "$subject" --arg t "$type" --arg id "$(node -p 'crypto.randomUUID()')" \
    '{submissionId:$id,subject:$s,appointmentTypeId:$t,clinicianId:"clin-brandt",reasonForVisit:"Fatigue and low mood"}')" | jq -er .encounterId)
  echo "subject=$subject encounter=$encounter"
  ```

- **Switch the clinic to US units.** `click` button `"Alex Chen admin · Northside Hospital"` (the admin lands on `Staff`), then link `"Clinical settings"`, and `preview_wait_for` `text: "Clinical coding and units"`. `select` `values: ["us-customary"]` on combobox `"Unit system"`, `click` button `"Save clinical settings"` and `preview_wait_for` `text: "Saved."`. `GET $base/clinical-settings` as `dev-brandt` includes `"terminologyRegion":"eu","unitSystem":"us-customary"` (alongside `resultRelease`, `resultHoldDays` and `updatedAt`).
- **Room in US units.** Sign out, sign in as `"Ines Moreau nurse · Northside Hospital"`, `click` `role=region[name="Today's patients"] >> role=link[name=/Rosa Mendes/]` (today's list has links, not rows; the home card's `Room patient` may open another waiting patient). The vitals read `Temperature (°F)`, `Height (in)` and `Weight (lb)`. `type` `clear: true` `132` / `84` / `76` on `"Systolic (mmHg)"` / `"Diastolic (mmHg)"` / `"Heart rate (bpm)"`, `98.6` on `"Temperature (°F)"`, `70` on `"Height (in)"` and `180` on `"Weight (lb)"`. BMI reads `25.8`.
- **Coded allergy.** `type` `peanut` on combobox `"Substance"`, `click` `role=option[name=/^Peanut SNOMED CT 256349002/]`. The form shows `Category` = `Food`. `select` `values: ["high"]` on `"Criticality"`, `type` `Lip swelling, hives` on `"Reaction"`, `select` `values: ["severe"]` on `"Severity"`, `click` button `"Add allergy"` and `preview_wait_for` `text: "Reviewed"`. `click` button `"Complete rooming"`.
- **Stored canonical metric.** `as dev-moreau "$base/encounters/$encounter" | jq '{vitals:.rooming.vitals, added:.rooming.allergyReview.added}'` shows `temperatureC` `37`, `heightCm` `177.8`, `weightKg` `81.6466266`, `bmi` `25.8`, and the allergy with `code.code` `256349002`, `category` `food`, `criticality` `high`, `severity` `severe`. Textbox `"Objective"` (physician, after `Start visit`) reads `BP 132/84 mmHg, HR 76 bpm, Temp 98.6 °F, Height 70 in, Weight 180 lb, BMI 25.8`.
- **Document as the physician.** Sign in as `"Dr. Lucas Brandt physician · Northside Hospital"`, open the visit and `click` `"Start visit"`. `type` `clear: true` text on `"Assessment"` and `"Plan"` (both required).
  - `type` `anxiety` on combobox `"Find a diagnosis"`, `click` `role=option[name=/Generalized anxiety disorder ICD-10 F41.1/]`, `click` checkbox `"Add to problem list"`, then set the `Onset` date input with `preview_evaluate` `(() => { const i = document.querySelector('input[type=date]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, '2026-09-01'); i.dispatchEvent(new Event('input', { bubbles: true })); return i.value; })()`, which returns `"2026-09-01"`. Keyboard typing fills the segments in the browser locale's order from whichever segment has focus.
  - `click` `role=button[name=/Mental health suggested/] >> nth=0`: the diagnosis now shows `Mental health ×`.
  - `type` `sertra` on combobox `"Start medication"`, `click` `role=option[name=/^Sertraline/]`, `type` `50` on `"Dose"`, `select` `values: ["Once daily"]` on `"Frequency"` (Route defaults to `Oral`), `type` `Take in the morning` on `"Instructions"`, `click` `"Add to changes"`. The line reads `Sertraline ATC N06AB06 · 50 mg · Oral · Once daily — Take in the morning` with its own `+ Mental health suggested`; `click` it.
  - `type` `metabolic` on combobox `"Find a lab test"`, `click` `role=option[name=/Basic metabolic panel/]`, `type` `Fasting, within 1 week` on `"Instructions"`, `click` `"Add"`. The order reads `Basic metabolic panel - Serum or Plasma LOINC 24321-2 · Fasting, within 1 week`.
  - `select` `values: ["imaging"]` on `"Type"`, `type` `chest` on combobox `"Find an imaging study"`, `click` `role=option[name=/Plain chest X-ray/]`, `type` `PA and lateral` on `"Instructions"`, `click` `"Add"`: the line reads `Plain chest X-ray SNOMED CT 399208008`. `select` `values: ["referral"]`, `type` `Sleep clinic` on combobox `"Find a referral"`, `click` `role=option[name=/as Uncoded/]`, `type` `Assess for sleep apnea` on `"Instructions"`, `click` `"Add"`: the line reads `Sleep clinic Uncoded`.
- **Review labels.** `click` tab `"Review & sign"`. Rows read `ENCOUNTERS Visit note` with `Mental health`, `VITALS BP 132/84 mmHg, HR 76 bpm, Temp 98.6 °F, …`, `CONDITIONS New problem: Generalized anxiety disorder` with `Mental health`, `MEDICATIONS Start: Sertraline` with `Mental health`, `ALLERGIES New allergy: Peanut` (no badge) and three `CARE-PLAN` rows: `lab: Basic metabolic panel …`, `imaging: Plain chest X-ray …` and `referral: Sleep clinic …`. An order's own label shows on its row and on the visit note once applied. This recipe's orders suggest no label. To check one, before signing go back to tab `"Visit note"`, `select` `values: ["lab"]` on `"Type"`, `type` `hiv` on combobox `"Find a lab test"`, `click` `role=option[name=/LOINC 75622-1/]` `type` instructions such as `Routine screening` on textbox `"Instructions"` (`Add` stays disabled until then) and `click` `"Add"`: there are now four `CARE-PLAN` rows. Then `click` the new order's `+ HIV / STI suggested` and return to `"Review & sign"`: that row and the visit note show `HIV / STI`. `click` `"Sign encounter"` and `preview_wait_for` `text: "Signed note"`.
- **Summary.** `click` link `"Open chart"`. Tab `Summary` is selected. Expect `Allergies`: `Peanut`, `SNOMED CT 256349002`, `High criticality`, `Allergy · food · severe · high criticality · Lip swelling, hives`; `Active problems`: `Generalized anxiety disorder`, `ICD-10 F41.1`, `Onset Sep 1, 2026`; `Active medications`: `Sertraline`, `ATC N06AB06`, `50 mg · Oral · Once daily`; `Latest vitals` in °F/in/lb; `Recent visits`: `Chronic care review` `Signed`; and `Shared data reflects what the patient consented to and may be incomplete.`
- **Flagged result.** `click` tab `"Notes"`, `select` `values: ["results"]` (label `Laboratory results`) on combobox `"Category"`, `type` `clear: true` `Fasting glucose` on `"Title"`. In `Structured entry`, `type` `glucose` on combobox `"Add observation"` and `click` `role=option[name=/^Glucose \[Mass\/volume\] in Serum or Plasma LOINC 2345-7/]`. `type` `142` on `"Value"` (unit prefilled `mg/dL`), `70` on `"Range low"` and `99` on `"Range high"`. The `Preview` reads `Glucose [Mass/volume] in Serum or Plasma 142 mg/dL (70–99) H`. `click` `"Sign off"`, `preview_wait_for` `text: "drafts save automatically"`, then tab `Summary`: `Recent results` lists `Fasting glucose` badged `Abnormal` with that observation in red.
- **History.** `click` tab `role=tab[name=/^Record/]`, `click` `role=row[name=/Generalized anxiety disorder/] >> role=button[name="Correct or retract"]`. The form shows `Structured entry` with `ICD-10 F41.1` and the onset, and `Sensitivity labels for the corrected version`. `type` `clear: true` `Generalized anxiety disorder, moderate` on `"Title"`, `type` a `"Reason"` and `click` `"Sign correction"`. `preview_wait_for` `text: "Show history (1)"`: only the new row shows. `click` `role=checkbox[name=/^Show history/]` and `preview_wait_for` `text: "Previous version"`: the old row reads `Previous version Generalized anxiety disorder · active ICD-10 F41.1 Onset Sep 1, 2026` with `Mental health` and no amend button.
- **Date validation (API).** `as dev-brandt "$base/patients/$subject/drafts" -d '{"clientDraftId":"'"$(node -p 'crypto.randomUUID()')"'","category":"conditions","labels":[],"content":{"title":"Asthma","onsetAt":"60901-02-02"}}' -o /dev/null -w '%{http_code}\n'` prints `400`; with `"onsetAt":"2026-09-01"` it prints `200`. That `200` leaves an `Asthma` draft under `Saved drafts`. The open chart does not refetch on its own, so the draft shows after `Refresh`, a reload or a new sign-in (as in **Result release**): then the tab becomes `Notes 1` (use `role=tab[name=/^Notes/]`) and the page has a second `Sign off`, so the composer's button in **Result release** is `role=button[name="Sign off"] >> nth=0`.
- **Patient units.** On a reset wallet (`preview_evaluate` also `localStorage.removeItem("glanis.unit-system")`), link Northside ([Patient app linking and sync](./patient-app-linking-and-sync.md): `Sharing` → `Issue link code`). In `Settings`, card `Units` defaults from the browser locale: an `en-US` browser shows checkbox `"✓ US (°F, in, lb)"`. Tab `Records` → `Vital signs` reads `Body temperature 98.6 °F, Body height 70 in, Body weight 180 lb`. `click` `role=checkbox[name=/Metric \(°C, cm, kg\)/]` in `Settings`; `Records` then reads `Body temperature 37 °C, Body height 177.8 cm, Body weight 81.6 kg` (both lines end with `Body mass index 25.8 kg/m²`). The `Mental health` badge shows on the condition, medication and visit note, not on the allergy.
- **Result release.** With the wallet linked:
  - As `Dr. Lucas Brandt`, `Summary` → `Recent results` → `click` `"Hold from the patient…"`. `select` `"Every new laboratory result"` on `"What to hold"`, `type` a reason in `"Reason (kept in the audit log)"` and `click` `"Hold"`. The card shows `Held from the patient: Every new laboratory result`, the reason and who set it.
  - Sign off a second `Laboratory results` note as in **Flagged result**, with two changes because of the `Asthma` draft: open the tab with `role=tab[name=/^Notes/]` and click `role=button[name="Sign off"] >> nth=0` (the composer's button).
  - `Recent results` and the `Record` row show that note with `Held from the patient by a physician`.
  - In the Patient App, `click` button `"Sync now"`. `Records` does not list the new result, and `Activity` shows `A clinician signed off a record`.
  - Read the hold and try lifting it as the nurse:

    ```bash
    as dev-brandt "$base/patients/$subject/chart" | jq -c '[.resultHolds[0].target, .unreleased[0].releaseAt]'
    hold=$(as dev-brandt "$base/patients/$subject/chart" | jq -er '.resultHolds[0].id')
    lift() { as "$1" -X POST "$base/result-holds/$hold/lift" -o /dev/null -w '%{http_code}\n' || true; }
    lift dev-moreau
    ```

    It prints `[{"kind":"patient"},null]` and `403`.
  - `click` `"Lift hold and release"`. The badge disappears, and the chart returns `"unreleased":[]` and `"resultHolds":[]`.
  - `click` `"Sync now"` in the Patient App. `Records` lists the result, and `Activity` shows `A result or report your clinic had held was released to you`.
  - `lift dev-brandt` prints `409` (already lifted).
  - Imaging reports keep a clinic-wide setting: as `Alex Chen`, `Clinical settings` → `Release imaging reports to the patient` → `After physician review`. A signed `Imaging` note then shows `Not yet released to the patient · releases <time>` and `Release now`.
- **External report (API, then both apps).** With no hold on the patient's results and the wallet linked, a physician places an order on a new visit, an admin registers the source, and the source delivers with its own token:

  ```bash
  now() { jq -nr --argjson h "${1:-0}" 'now + $h * 3600 | todate'; }
  visit=$(as dev-desk "$base/scheduling/walk-ins" -d "$(jq -nc --arg s "$subject" --arg t "$type" --arg id "$(node -p 'crypto.randomUUID()')" \
    '{submissionId:$id,subject:$s,appointmentTypeId:$t,clinicianId:"clin-brandt",reasonForVisit:"Screening"}')" | jq -er .encounterId)
  rev() { as dev-brandt "$base/encounters/$visit" | jq .revision; }
  as dev-brandt -X PUT "$base/encounters/$visit/rooming" -d "{\"expectedRevision\":$(rev),\"rooming\":{\"chiefComplaint\":\"Screening\",\"vitals\":{},
    \"medicationReconciliation\":[],\"allergyReview\":{\"state\":\"no-known-allergies\",\"items\":[],\"added\":[]}}}" >/dev/null
  as dev-brandt "$base/encounters/$visit/rooming/complete" -d "{\"expectedRevision\":$(rev)}" >/dev/null
  dx='{"system":"http://hl7.org/fhir/sid/icd-10","code":"Z11.4"}'
  as dev-brandt "$base/encounters/$visit" | jq -c --argjson dx "$dx" '{expectedRevision:.revision,documentation:(.documentation +
    {diagnoses:[{title:"Screening for HIV",code:$dx,primary:true,addToProblemList:false}]})}' |
    as dev-brandt -X PUT "$base/encounters/$visit/documentation" -d @- >/dev/null
  order=$(as dev-brandt "$base/encounters/$visit/lab-orders" -d "$(jq -nc --argjson dx "$dx" --arg id "$(node -p 'crypto.randomUUID()')" \
    --arg by "$(now 72)" '{submissionId:$id,title:"HIV screening",code:{system:"http://loinc.org",code:"75622-1"},
    instructions:"None",diagnoses:[$dx],expectedBy:$by[:10]}')" | jq -er .id)
  as dev-brandt -X POST "$base/lab-orders/$order/authorize" >/dev/null

  token=$(as dev-admin "$base/report-sources" -d '{"name":"Demo Exchange","authors":["Demo Laboratory"]}' | jq -er .token)
  mrn=$(as dev-desk "$base/patients" | jq -er --arg s "$subject" '.patients[] | select(.subject == $s) | .mrn')
  # report <id> <laboratory> <patient name> <status> <issued, hours from now>
  report() { jq -nc --arg id "$1" --arg lab "$2" --arg name "$3" --arg status "$4" --arg at "$(now "$5")" --arg mrn "$mrn" --arg order "$order" \
    '{reportId:$id,status:$status,orderId:$order,author:{organization:$lab},patient:{mrn:$mrn,displayName:$name,birthDate:"1969-07-02"},
    issuedAt:$at,sensitivity:[],result:{title:"HIV screening",code:{system:"http://loinc.org",code:"75622-1"},
    observations:[{name:"HIV 1 and 2",valueText:"Nonreactive"}]}}' | as "$token" "$base/report-deliveries" -d @- | jq -er .id; }
  status() { as dev-brandt "$base/encounters/$visit/lab-orders" | jq -c '[.orders[].status]'; }
  report R-1 "Demo Laboratory" "MENDES, Rosa" partial 0
  status
  report R-1 "Demo Laboratory" "MENDES, Rosa" final 1
  status
  other=$(report R-1 "Demo Laboratory" "Rosa Silva" corrected 2)
  unknown=$(report R-2 "Unknown Laboratory" "Rosa Mendes" final 0)
  as dev-moreau "$base/reports/held" | jq -c '.reports[] | [.reportId, .owner.displayName, .reasons]'
  attach=$(jq -nc --arg s "$subject" --arg o "$order" '{subject:$s,orderId:$o,note:"Checked with the patient"}')
  as dev-moreau "$base/reports/held/$other/attach" -d "$attach" -f -o /dev/null -w '%{http_code}\n' || true
  as dev-brandt "$base/reports/held/$other" | jq -c .report.patient.displayName
  as dev-brandt "$base/reports/held/$other/attach" -d "$attach" | jq -c keys
  as dev-brandt "$base/reports/held/$unknown/reject" -d '{"note":"Laboratory not known to us"}' | jq -c keys
  as dev-moreau "$base/reports/held" | jq -c .
  as dev-brandt "$base/patients/$subject/chart" |
    jq -c '.records[].header.body | select(.author.kind == "external") | [.author.reportId, .author.status, .labels]'
  ```

  Prints a receipt, `["placed"]`, a receipt and `["resulted"]`: the partial report leaves the order waiting, and the name's spelling holds neither. Then `["R-1","Dr. Lucas Brandt",["patient-name-differs"]]` and `["R-2","Dr. Lucas Brandt",["unknown-author","order-already-resulted"]]`, in either order, `403`, `"Rosa Silva"`, `["recordId","versionId"]`, `["id"]` and `{"reports":[]}`. The chart keeps `R-1` three times, as `partial`, `final` and `corrected`, each `["hiv-sti"]`. After `Refresh`, `Recent results` shows `HIV screening` once, with `No review recorded`, `Corrected result` and `Reported by Demo Laboratory, received through Demo Exchange`; its `Record` row reads `Filed <time>`. After `Sync now`, the Patient App's `Records` shows `Corrected by the laboratory: this replaces what it reported before. Reported by Demo Laboratory. Your clinic did not write it.`
- **Result review (API and browser).** Continue from the external report. The chart shows `1 result to review` above its sections, and `Results` in the navigation shows `1`:

  ```bash
  review=$(as dev-moreau "$base/result-reviews" | jq -er '.results[] | select(.reason == "corrected") | .id')
  ack() { as "$1" -X POST "$base/result-reviews/$2/acknowledge" -d '{}' -o /dev/null -w '%{http_code}\n' || true; }
  ack dev-moreau "$review"
  older=$(as dev-brandt "$base/patients/$subject/chart" | jq -er '.resultReviews[0].id')
  ack dev-brandt "$older"
  ```

  Prints `403` and `409`. To cancel a result, `report R-1 "Demo Laboratory" "Rosa Mendes" cancelled 3`: both apps show the last values as `Cancelled by the laboratory`, the review opens again and the order returns to `placed`. Without that, `click` `"Acknowledge and close review"`: the panel and the count disappear, `Recent results` shows `Reviewed by Dr. Lucas Brandt`, and `status` prints `["reviewed"]`. Escalation needs the clock: run `pnpm clinic:replay`, where the covering physician reviews an overdue corrected result.
- **Follow-up (both apps).** Instead of closing that review with an empty form, `type` a text in `"Note to the patient (optional)"`, `click` checkbox `"Assign a follow-up"`, fill `"What to do"` and `"Due"`, `select` `Ines Moreau` on `"Assign to"`, then `click` `"Acknowledge and close review"`. The chart shows `1 open follow-up` for her, and after `Sync now` the Patient App's `Records` shows the text under `A note from your clinician about this result:`. Send the laboratory's next version with a later issue time: the chart adds a follow-up `Note to the patient is out of date` for `Dr. Lucas Brandt`. A new note with the next review closes it. For a patient who has not linked the app, the form asks `"Who contacts the patient"`. That colleague then records each try with `"Record attempt"`, and `Reached and told` closes the follow-up.
- **Restore defaults.** As `Alex Chen`, `click` link `"Clinical settings"`, then `select` `values: ["metric"]` on `"Unit system"` and `values: ["immediate"]` on `"Release imaging reports to the patient"`, then save, so later recipes see metric labels and immediate imaging reports.
- **Proof.** Save the following under `.verify-artifacts/structured-clinical-record/<run-id>/`:
  - screenshots, each with `.aria.txt`: `settings.png`, `rooming-us.png`, `review-labels.png`, `summary.png`, `result-flagged.png`, `history.png`, `patient-units-us.png`, `patient-units-metric.png`, `held-summary.png`, `patient-before-release.png`, `patient-after-release.png` and `patient-activity-released.png`;
  - `api.txt`, containing the settings, the stored rooming, chart labels and codes, the date `400`/`200`, and the hold's `403`/`409` plus `resultHolds` and `unreleased`.

## Gotchas

- The unit system is clinic-wide and changes every clinician's vitals labels (`Height (in)` vs `Height (cm)`). Run this recipe last in a chain, or restore `metric`, or [Encounter rooming, documentation and signing](./encounter-rooming-documentation-and-signing.md) cannot find `"Height (cm)"`.
- Lab result units (`mg/dL`, `mmol/L`) are never converted; only body temperature, height and weight follow the unit system.
- The bundled terminology catalog is a small development starter set. Search for one of its concepts (`anxiety`, `peanut`, `sertra`, `metabolic`, `glucose`, `chest`, `tension`); anything else offers only `Record “<text>” as Uncoded`, which shows an `Uncoded` badge.
- The `eu` region lists WHO ICD-10, SNOMED CT and ATC; `us` lists ICD-10-CM, SNOMED CT and RxNorm. Option names include the system, so regex locators should not pin the region unless the run set it.
- Two `+ Mental health suggested` buttons exist once both the diagnosis and the medication are added: use `>> nth=0` or a fresh snapshot.
- Suggestions never apply themselves to what a clinician signs; an outside report gets them when it is filed. A visit-wide label (`Sensitivity labels for visit records`) applies to every output; an item label applies to its record and the visit note.
- Clinical date inputs cap the year at four digits and keep their last valid date if a browser still produces a longer year (`Enter a date with a four-digit year.`). Core refuses non-ISO dates with `400`.
- The visit note's text keeps the units the clinic used when signing. A `Vital signs` record has no signed text, only measurements, shown in the viewer's unit setting, so one card never mixes °F and °C.
- `Record` counts and `Summary` show current versions only; corrected and entered-in-error rows appear only with `Show history`.
- A hold on a patient covers new results only: later versions of a result they already have still reach them. Hold that result itself to stop those. Lifting one hold releases nothing that another still covers.
- The imaging setting in force at sign-off decides. Switching back to `Immediately on sign-off` does not release reports already held.
- The Patient App can see that a record was signed off before it is released, because the `A clinician signed off a record` audit event is not held.
- A correction to a held result or report waits with it. A correction to a released one goes out at once. `Release now` on a chart loaded before a newer held correction returns `409`: refresh and review it first.
- Marking a held version entered in error withdraws it and every earlier held version of the record. A later correction is new to the patient, so it is held again.
- `.results` leaves out results that are still held, because the visit note reaches the patient at once. The `Recent results` card still shows them with the badge.
- A held imaging report past its release time goes out at the patient's next sync. There is no timer: until that sync the badge reads `Not yet released to the patient · releases at their next sync`, and `.results` still leaves it out.
