# Encounter rooming, documentation and signing

A checked-in visit becomes an encounter that the care team works through `Arrived → Roomed → In progress → Signed`. The nurse rooms the patient: chief complaint, vitals with computed BMI, medication reconciliation and allergy review. The physician writes the templated note with smart text, coded diagnoses, orders and a care plan, reviews what signing will publish, and signs. Signing publishes the records to the chart and the linked Patient App.

## Sub-features

- `blocked-note` retains unfinished rooming work and lets a physician remove a withdrawn plan independently.
- `today` groups today's patients by what happens next: `Waiting to be roomed`, `Ready for the doctor` (`Ready for you` for a physician), `Visit started`, `Expected` and a collapsed `Done`. A physician sees their own patients unless `All doctors' patients` is checked, plus earlier unsigned visits under `To finish`. The list refreshes itself and says `Not updated since <time>` when it cannot.
- `up-next` shows the next patient on `My day` / `Today` with one action: `Open visit` (physician), `Room patient`, or for an expected patient `Check in` (physician) / `Show in schedule` (nurse). An expected patient 15 or more minutes late yields to the next one due.
- `overview` opens a visit for the physician on reason, vitals, allergies, medications, problems and last visit. Each allergy says what this visit's review made of it (`Confirmed this visit`, `New this visit`, `No known allergies, recorded this visit`, …). Allergies held only in received records are flagged there and in the rooming review, not named.
- `tracker` (`/clinic/tracker`, `Unsigned visits` for the admin, `All unsigned visits` in the physician's list) lists open encounters oldest first.
- `rooming-autosave` autosaves rooming (`Saved <time>`).
- `bmi` computes BMI from height and weight.
- `rooming-incomplete-confirm` asks for confirmation before completing rooming without blood pressure or heart rate.
- `complete-rooming` moves the encounter to `Roomed` and seeds the note from the appointment type's template (`.cc` → chief complaint, `.vitals` → vitals).
- `start-visit` moves a roomed encounter to `In progress` (physician only).
- `documentation` covers the template switch, section text, `Insert…` smart text, coded diagnoses picked by terminology search (`Find a diagnosis`; `Enter a code by hand` is the manual fallback) with `Add to problem list` and onset, coded medication starts with dose, route, frequency and PRN, coded procedures with date and performer, per-entry sensitivity labels with code-based suggestions, orders and prescriptions, visit-wide sensitivity labels and the care plan.
- `review` shows `Everything required is documented.` and the list of records `SIGNING PUBLISHES TO THE PATIENT’S RECORD`.
- `sign` locks the note (`Signed note`, `Signed by …`) and publishes records to the chart and wallet.
- `lab-order` (API only) drafts a coded laboratory order on a visit in progress. A physician authorizes it and signing refers to it once. Cancelling or retracting the visit flags it. The dev node has no laboratory connected, so sending answers `409`; the clinic replay covers delivery, retries and cancellation at a simulated laboratory. A flag stays open until a physician reconciles the order.
- `lab-requisition` prints a placed order from the card `Laboratory orders` on the visit (physician only), with labelled blanks for what Glanis does not store.
- `role-boundaries` gives the desk and admin `403` on the encounter, and the nurse `403` on sign.

## How to get to it (user POV)

- Nurse: sign in as `Ines Moreau nurse · Northside Hospital` (opens `Today`) → `Room patient`, or a name in `Today's patients`.
- Physician: sign in as `Dr. Lucas Brandt physician · Northside Hospital` → `My day` → `Open visit`, or a name in `Today's patients` → `Start visit` → tabs `Overview`, `Rooming`, `Visit note`, `Review & sign`.
- From the desk calendar, clinical staff also get `Open visit` on a checked-in appointment.

## Driving it with the T3 preview and curl

Preconditions:

- [Front desk registration and calendar](./front-desk-registration-and-calendar.md) checked in the `Noor Haddad` walk-in (`Headache for three days`). [Practice and scheduling setup](./practice-and-scheduling-setup.md) made `Follow-up SOAP` the default template for `Follow-up visit`.
- For the wallet check, `patientTabId` has Northside linked ([Patient App visits](./patient-app-visits.md)).
- Read the walk-in's `encounterId` from the desk appointments API (as `dev-brandt`) or from the URL after opening the visit.

- **Room as the nurse.** Sign out, then sign in as `"Ines Moreau nurse · Northside Hospital"` and `preview_wait_for` `text: "Waiting to be roomed"`. `click` link `"Room patient"` (it takes the longest-waiting patient whose rooming nobody has started, or the longest-waiting one if rooming has started for all; to pick another, `click` their name in region `"Today's patients"`), then `preview_wait_for` `urlIncludes: "/encounters/<encounterId>"` with the walk-in's saved id (stop if another encounter opened) and `text: "Complete rooming"`. Textbox `"Reason for visit / chief complaint"` holds `Headache for three days`.
- **Incomplete-vitals confirm.** Before entering vitals, `click` button `"Complete rooming"`. Without blood pressure or heart rate it opens a `confirm` dialog (`Rooming is incomplete:` followed by one bullet per gap, such as `• Blood pressure or heart rate is missing.` and `• Allergies are not reviewed.`, then `Complete rooming anyway?`). `preview_status` shows it under `dialog`. Answer with `preview_dialog` `accept: false` to go back.
- **Enter vitals.** `type` `clear: true` `128` on `"Systolic (mmHg)"`, `82` on `"Diastolic (mmHg)"`, `72` on `"Heart rate (bpm)"`, `180` on `"Height (cm)"` and `81` on `"Weight (kg)"`, then `click` checkbox `"No Known Allergies"`. `preview_wait_for` `text: "Reviewed"`. The BMI status reads `25`.
- **Partial allergy review.** On a separate visit whose patient has two chart allergies, `click` `Confirm` for one. `Allergy review` shows no `Reviewed` badge, and the `Complete rooming` confirm lists `• Allergies are not reviewed.` The physician's `Overview` marks that allergy `Confirmed this visit` and the other `Not reviewed this visit`. Answer the other one: `Reviewed` appears and the bullet goes.
- **Complete rooming.** `click` button `"Complete rooming"`. The button disappears and the patient moves to `Ready for the doctor` in the list. Over the API, `GET /v1/encounters/<id>` as `dev-moreau` returns `"status":"roomed"`, `rooming.vitals.bmi` `25`, and `documentation.sections` `Subjective: Headache for three days` and `Objective: BP 128/82 mmHg, HR 72 bpm, Height 180 cm, Weight 81 kg, BMI 25` from `Follow-up SOAP`.
- **Start the visit as the physician.** Sign in as `"Dr. Lucas Brandt physician · Northside Hospital"`, `click` link `"Open visit"`. Tab `"Overview"` is selected; regions `Reason for visit`, `Vitals`, `Allergies` and `Medications` show what rooming recorded, `Active problems` comes from the chart and `Last visit` from earlier signed visits. `click` button `"Start visit"`. Tab `"Visit note"` is selected and combobox `"Template"` shows `Follow-up SOAP`.
- **Document.** `type` `clear: true` on textbox `"Assessment"` (`Tension-type headache, no red flags.`) and on textbox `"Plan"` (`Hydration, sleep hygiene, review in two weeks.`): both are required. Under `Diagnoses / assessment`, `type` `tension` on combobox `"Find a diagnosis"` and `preview_wait_for` `text: "G44.2"`, then `click` `role=option[name=/Tension-type headache.*ICD-10 G44\.2/]` (the clinic's default `eu` region lists WHO ICD-10 and SNOMED CT matches). The line reads `ICD-10 G44.2 Tension-type headache`. `click` checkbox `"Add to problem list"`: an `Onset` date input appears (leave it empty). Under `Orders & prescriptions`, `select` `Lab` on combobox `"Type"`, `type` `metabolic` on combobox `"Find a lab test"` and `click` `role=option[name=/Basic metabolic panel/]` (`Record “…” as Uncoded` is the escape hatch for a test outside the terminology), `type` `Fasting, this week` on textbox `"Instructions"`, then `click` button `"Add"`. `type` `Headache diary; return if worsening.` on textbox `"Care plan"`. The status `Saved <time>` updates after each pause.
- **Review.** `click` tab `"Review & sign"` (the header has a button of the same name) and `preview_wait_for` `text: "Everything required is documented."`. The publish list reads `ENCOUNTERS Visit note`, `VITALS …`, `CONDITIONS New problem: Tension-type headache`, `ALLERGIES No Known Allergies`, `CARE-PLAN lab: Basic metabolic panel …` and `CARE-PLAN Care plan`.
- **Nurse cannot sign (API).** Before signing, `curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -H "Authorization: Bearer dev-moreau" -d '{"expectedRevision":1}' "http://127.0.0.1:$CORE_PORT/v1/encounters/<id>/sign"` prints `403`. `GET /v1/encounters/<id>` prints `403` for `dev-desk` and `dev-admin`.
- **Sign.** `click` button `"Sign encounter"` and `preview_wait_for` `text: "Signed note"`. The page shows `Signed by Dr. Lucas Brandt (physician) on <date>`, the locked sections, and `PUBLISHED TO THE RECORD` with 6 entries. The header badge reads `Signed`, and the patient moves to `Done` in the list.
- **Patient wallet receives the records.** On `patientTabId`, `click` button `"Sync now"`, then tab `role=tab[name=/^Records/]`, and `preview_wait_for` `text: "Tension-type headache"`. Expect `No known allergies`, `Tension-type headache`, `Vital signs`, `Basic metabolic panel`, `Care plan` and `Visit note — Follow-up visit`, all from `Northside Hospital`.
- **Verify the chart over the API.** `curl -sS -w '\nHTTP %{http_code}\n' -H "Authorization: Bearer dev-brandt" "http://127.0.0.1:$CORE_PORT/v1/patients/<subject>/chart"` returns `200` with 6 `records` (categories `encounters`, `vitals`, `conditions`, `allergies` and 2× `care-plan`).
- **Proof.** Save `rooming.png` + `.aria.txt`, `review.png` + `.aria.txt`, `signed.png` + `.aria.txt`, `wallet-records.png` + `.aria.txt`, and `api.txt` under `.verify-artifacts/encounter-rooming-documentation-and-signing/<run-id>/`.

- **Laboratory order (API).** In a visit `In progress` with at least one saved diagnosis, set `ENCOUNTER_ID` from its URL:

  ```bash
  base="http://127.0.0.1:$CORE_PORT/v1"
  as() { local who=$1; shift; curl -sS -H "Authorization: Bearer $who" -H 'Content-Type: application/json' "$@"; }
  dx=$(as dev-brandt "$base/encounters/$ENCOUNTER_ID" | jq -c '.documentation.diagnoses[0].code')
  order=$(as dev-moreau "$base/encounters/$ENCOUNTER_ID/lab-orders" -d "$(jq -nc --argjson dx "$dx" --arg id "$(node -p 'crypto.randomUUID()')" \
    --arg by "$(date -u -d '+3 days' +%F)" '{submissionId:$id,title:"Potassium",code:{system:"http://loinc.org",code:"2823-3"},
    instructions:"Fasting",diagnoses:[$dx],ownerId:"clin-brandt",expectedBy:$by}')" | jq -er .id)
  as dev-moreau -X POST "$base/lab-orders/$order/authorize" | jq -c .code
  as dev-brandt -X POST "$base/lab-orders/$order/authorize" | jq -c '[.status, .delivery]'
  as dev-brandt -X POST "$base/lab-orders/$order/send" | jq -c '[.code, .message]'
  as dev-moreau -X POST "$base/lab-orders/$order/requisition" | jq -c .code
  as dev-brandt -X POST "$base/lab-orders/$order/requisition" | jq -c '[.test.title, .authorizedBy]'
  revision=$(as dev-brandt "$base/encounters/$ENCOUNTER_ID" | jq .revision)
  as dev-brandt "$base/encounters/$ENCOUNTER_ID/cancel" -d "{\"expectedRevision\":$revision,\"reason\":\"Left\"}" | jq -c .status
  as dev-brandt "$base/lab-orders/outstanding" | jq -c '.orders[] | [.status, .flag.reason, .owner.displayName]'
  settled=$(as dev-brandt "$base/lab-orders/outstanding" | jq -c --arg id "$order" \
    '.orders[] | select(.id == $id) | {flaggedAt:.flag.since,outcome:"will-not-run",note:"By telephone"}')
  as dev-moreau "$base/lab-orders/$order/reconcile" -d "$settled" | jq -c .code
  as dev-brandt "$base/lab-orders/$order/reconcile" -d "$settled" | jq -c '[.status, .flag.reconciliation.outcome]'
  ```

  Prints `"forbidden"`, `["placed",null]`, `["conflict","No laboratory is connected to this clinic."]`, `"forbidden"`, `["Potassium","Dr. Lucas Brandt"]`, `"cancelled"`, `["placed","visit-cancelled","Dr. Lucas Brandt"]`, `"forbidden"` and `["placed","will-not-run"]`. To print instead, reload the visit before cancelling it and `click` button `"Print requisition for Potassium"`. To check signing instead, skip the cancellation: the chart then holds one `care-plan` record whose `content.order.id` is the order's id.
- **Blocked draft.** In a separate run stop before signing, after saving the diagnosis, order and plan. Set `ENCOUNTER_ID` from the visit URL. Create an independent Northside source and cite it only in the plan. These commands use Bash and jq.

  ```bash
  base="http://127.0.0.1:$CORE_PORT/v1"
  visit="$base/encounters/$ENCOUNTER_ID"
  doctor() { curl -fsS -H 'Authorization: Bearer dev-brandt' -H 'Content-Type: application/json' "$@"; }
  current=$(doctor "$visit")
  subject=$(jq -er .subject <<<"$current")
  draft=$(doctor "$base/patients/$subject/drafts" -d "$(jq -nc --arg id "$(node -p 'crypto.randomUUID()')" '{clientDraftId:$id,"category":"conditions","labels":[],"content":{"title":"Test condition"}}')")
  source=$(doctor "$base/drafts/$(jq -er .id <<<"$draft")/sign-off" -d "$(jq -c '{expectedRevision:.revision}' <<<"$draft")")
  version=$(jq -er .header.body.versionId <<<"$source")
  record=$(jq -er .header.body.recordId <<<"$source")
  doctor -X PUT "$visit/documentation" -d "$(jq -c --arg v "$version" '{expectedRevision:.revision,documentation:(.documentation + {carePlanSourceVersionIds:[$v]})}' <<<"$current")" | jq -e '.revision'
  ```

  On `clinicianTabId`, `click` tab `Rooming` and `type` `12.` with `clear: true` in textbox `Height (cm)`. Run the following withdrawal.

  ```bash
  doctor "$base/records/$record/retractions" -d '{"status":"retracted-wrong-patient","reason":"Test correction"}'
  doctor "$visit" | jq -e '.requiresNoteReset and .canRemoveWithdrawnPlan and (.documentation.carePlan == "")'
  ```

  `click` link `My day`, wait at least five seconds for the cached visit to go stale, then open this visit from the list. Wait for `Note unavailable`. Use `preview_evaluate` with `window.savedConfirm = window.confirm; window.confirm = () => false`, `click` `Start a clean note` and verify the blocked screen remains. Use `preview_evaluate` with `window.confirm = () => true`, `click` `Remove withdrawn care plan` and restore `window.confirm = window.savedConfirm`. Click `Rooming` and verify height still reads `12.`. Check the saved fields with a fresh read.

  ```bash
  doctor "$visit" | jq -e --argjson before "$current" '(.requiresNoteReset != true) and (.documentation == ($before.documentation + {carePlan:""}))'
  ```

- **Note citation.** On a separate unsigned visit repeat the blocked draft steps with `sourceVersionIds` in place of `carePlanSourceVersionIds`. After retraction, expect `.requiresNoteReset == true` and `.canRemoveWithdrawnPlan != true`. Reopen the visit and verify that only `Start a clean note` is offered. `Remove withdrawn care plan` must be absent.
- **Cancelled visit.** After the note citation check, click `Schedule` with the unfinished height still retained. Run the following command from the same shell. Wait at least five seconds, then use browser Back in the same tab and verify that `Cancelled visit` hides the note. Click `Discard my unsaved copy` and verify the button and unsaved warning disappear.

  ```bash
  doctor "$visit/cancel" -d "$(doctor "$visit" | jq -c '{expectedRevision:.revision,reason:"Patient left"}')" | jq -e '.status=="cancelled"'
  ```

## Gotchas

- Rooming reads the chart first. Until it loads, an unchecked `No Known Allergies` is disabled (a checked one stays enabled so it can be cleared). If it cannot be read, the medication and allergy cards say `Could not read the chart. Open it to check.`, a `Retry` button appears above them, and the `Complete rooming` confirm adds `• The chart has not been read: medications and allergies may be missing.`
- Signing needs at least one coded diagnosis (`No diagnosis yet. Signing needs at least one coded diagnosis.`), and every `· required` section must have text.
- `Instructions` and `Add` are unique only while no medication start or procedure is being composed: picking one in `Start medication` or `Add procedure` opens a form: the medication form has its own `Instructions`, `Add to changes` and `Add`, the procedure form `Performed on`, `Performed by`, `Cancel` and `Add`. Finish or `Cancel` it first, or snapshot and use refs.
- Coded pickers (`Find a diagnosis`, `Start medication`, `Add procedure`, rooming `Substance`) search after 2 characters. Options are `role=option` named `<display> <system> <code>`; `Start medication`, `Add procedure`, `Substance` and the order pickers (`Find a lab test`, `Find an imaging study`, `Find a referral`) end with `Record “<text>” as Uncoded`. That option appears after 1 character, when it is the only option and `Enter` selects it. From 2 characters, coded matches come first and `Enter` skips the uncoded option while the search is pending. Click a coded option explicitly. The bundled catalog is a small development starter set; search for one of its concepts.
- Orders and prescriptions publish as local `care-plan` / `medications` records only. Signing does not transmit them to a lab or pharmacy, so never claim delivery.
- Sensitivity labels checked under `Sensitivity labels for visit records` apply to every published record of the visit. Each coded entry also has its own labels (`Label…` select, `+ <label> suggested` buttons when its code suggests one, e.g. F41.1 → `Mental health`); those apply only to that entry's record and the visit note. Suggestions never apply themselves. `Review & sign` badges each output with its own labels.
- `Saved <time>` and `Arrived <time>` use the browser's time zone, not the clinic's.
- Both rooming and the note autosave to the node, debounced. Until a save succeeds, edits live only in that tab. Keep it open through outages. After session expiry, unlock with the same account.
- The admin's `Unsigned visits` lists the tracker without an `Open` button. The receptionist has no such link, and both get `403` from the encounter API.
- A second open encounter (from the app check-in) stays under `Waiting to be roomed`. Leave it, or use `More` › `Cancel encounter`, before reporting tracker counts.
