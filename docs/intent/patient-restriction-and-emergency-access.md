# Patient Restriction & Emergency Access

**Status: proposal. Nothing here is built, and each increment needs approval before work starts.** The regulatory notes are research, not legal advice.

## Why This Exists

Patients should be able to hide a record from clinicians, including at the clinic that wrote it. Clinicians should be able to reach hidden information in an emergency, on the record and with the patient told ([vision.md](../vision.md), Principles 1 and 5). The two belong together: hiding a clinic's own records without an emergency route would be unsafe.

**Labels describe data. Consent and restrictions decide access.** A sensitivity label never hides a record inside the clinic by itself.

---

## What Exists Today

Checked in the code at `e62b22e`.

| Area | Today |
| --- | --- |
| Labels | Six clinician labels sit in the signed header of each [record version](../../packages/domain/src/records.ts). `patient-restricted` cannot appear there: it exists only in a separate patient-signed statement. The [rules](../../packages/domain/src/evaluation.ts) can also add clinician labels to a signed version, but no app flow does. |
| Inside the authoring clinic | Labels are shown, not enforced. Physicians and nurses read [the whole chart](../../services/core/src/services/clinical.ts). |
| Between clinics | A [grant](../../packages/domain/src/consent.ts) must cover the category and every clinician label. No grant covers a restricted record. |
| Restriction | The node verifies, stores and enforces a restriction attached to a [delivery](../../services/core/src/services/delivery.ts). The [wallet](../../packages/patient-core/src/wallet.ts) never sends one. The node cannot receive or store a lift, so a restriction sent today would be permanent. |
| Losing access | A received copy no grant covers is [deleted if never opened, sealed if opened](../../services/core/src/services/retention.ts). |
| Emergency access | Not built. [Clinic Day](./clinic-day-and-encounters.md) and [Clinic Operations](./clinic-operations-and-reliability.md) describe it. The [roadmap](../roadmap.md) places it in step 4. |

---

## Restriction: What the Patient Can Do

A restriction answers two questions: **what** is hidden, and **from whom**.

| | Choices |
| --- | --- |
| **What** | One record (every version, past and future), a category, a sensitivity label, or everything. Category and label rules also cover records signed later. |
| **From whom** | Every clinic, one clinic, or one named clinician. |

- **Set.** From a record, or from a "Who can see my records" screen. The app shows how many records are affected and the warning below, and asks for confirmation.
- **View.** One list of active restrictions with their audience, date and state: *applied*, or *waiting for [clinic]*. The patient always sees their restricted records, badged "Restricted by you".
- **Change.** A change replaces the old restriction in one step, so nothing is exposed in between.
- **Lift.** The app says who will be able to see what again. Lifting never widens a grant.
- **Most protective wins.** A record is hidden if any active restriction covers it, whatever a grant says.
- **Never against the patient.** Labels and restrictions never limit the patient's own view, sync, backup or export.

**Draft risk warning, to be reviewed by clinicians:** "Clinicians won't see this, and Glanis won't tell them something is hidden. They could miss an allergy, a medicine that interacts, or a diagnosis that changes your care. In an emergency, a clinician may open it. You'll be told if they do. Other notes may still mention it."

The last sentence matters. Hiding a medication does not hide a visit note that names it. The app should list records known to cite the hidden one and offer to restrict them too. It cannot find every free-text mention.

---

## What Clinicians See

The clinician's view must match the view of a patient for whom the record was never there. That rules out placeholders, counts, "restricted" badges and distinct errors. These places need care:

- **Delivery counts.** The chart shows how many records each grant delivered. That number would not drop when a record is hidden.
- **Discovery.** The categories a clinic is told exist elsewhere must ignore restricted records.
- **Actions on a hidden record.** Opening, correcting or citing it must answer as if it did not exist.
- **Drafts already citing it.** Today a missing source blocks signing with a "withdrawn" message, which would reveal the change.
- **Audit exports.** Practice admins can export event types, so a "restriction applied" event would reveal it. Removing the event leaves a gap in the sequence numbers.
- **Summaries and exchange.** Restricted data is left out, never sent marked as restricted. HL7 has a code for patient-requested restriction (ActCode `PRS`). Keep it for internal and audit use. An empty section must not use a "withheld" reason.

Some disclosure cannot be prevented. A clinician may remember the record or have printed it, and may notice that it disappeared. The node's operator can see stored restrictions.

### Hidden data and clinical safety

A clinician who cannot see an allergy may prescribe the drug. Any specific warning reveals that something is hidden. No option removes this conflict.

| Option | Protects the patient by | Cost |
| --- | --- | --- |
| **A. Hide silently** | The warning when the patient sets the restriction | Highest clinical risk. A clear check may be falsely reassuring. |
| **B. Same notice on every chart** | "This chart may be incomplete. Ask about allergies and medicines", for every patient | Reveals nothing. Easy to ignore. |
| **C. Safety floor** | Never hiding allergies and active medications | Strong safety. Limits the patient's right, and an HIV or psychiatric medicine reveals the diagnosis. |
| **D. Check hidden data, warn the clinician** | "Possible interaction, ask the patient" | Catches real harm. Reveals that something is hidden, and trying drugs one by one can reveal what. |
| **E. Check on the patient's device** | Telling the patient that a new prescription may conflict with something they hid | Reveals nothing to the clinic. May arrive after the prescription, and needs the app and interaction data on the device. |
| **F. Patient decides per record** | "Hide, but allow safety warnings" as a choice when restricting | Respects the patient. Harder to explain, and warnings still reveal something. |

**Recommendation, not a decision:** B for every chart from the start, E once interaction checks exist, and F as the only route to D. Choose before increment 7, the first to hide a clinic's own records. Until then restriction affects only records shared from other clinics, where history is already presented as possibly incomplete.

Under every option, an interaction check must say it covered *visible* records, for every patient. "No known allergies" needs its own rule: today sign-off refuses that statement while an active allergy exists. Refusing it because of a hidden allergy reveals the allergy. Accepting it signs a false statement.

---

## Emergency Access

The values below are starting points for review.

| Topic | Proposal |
| --- | --- |
| **Who** | An active physician signed in at the clinic, who confirms their identity again. Never desk staff, admins or AI agents. |
| **Where** | The same action on every chart, whether or not anything is hidden. A button that appeared only when needed would reveal the restriction. |
| **Reason** | A coded reason (for example, the patient cannot consent and faces serious harm) and a written explanation. Both are required. The patient will read them, and the form says so. |
| **Scope** | One clinician, one patient. It lists records hidden *by a restriction*. Each is opened separately. It does not revive expired or revoked grants. If nothing is hidden, it says nothing more is available. That use is still logged and disclosed. |
| **Duration** | One hour, then it closes by itself. Extending needs a new reason. |
| **Limits** | No bulk opening, export, or sharing with another clinic or colleague. The restriction stays in force for everyone else and resumes afterward. |
| **Afterward** | A note written from hidden information is a new record and can repeat it. The app points the patient to it so they can restrict it too. |

**The audit log holds** who (with role), which patient, when it started and ended, the reason, every record listed or opened, and every refused attempt. It uses the existing tamper-evident log. If the log entry cannot be written, access is refused.

**Telling the patient.** A prominent notice in the app at the next sync, separate from routine activity, with who, when, why and what was opened. If the app cannot be reached, the clinic gets a task to contact the patient.

**Telling the clinic.** Each use enters a review queue. The reviewer sees who, when, why and how many records were opened, not their contents, and records an outcome. Today's audit export omits patients and details, so it cannot support this review.

Medico-legal review of sealed records is a separate, non-emergency route. It stays separate in the roadmap and is not planned here.

---

## How It Fits the Rest of Glanis

- **Signed records.** Nothing is re-signed. A restriction is a separate patient-signed statement, so it applies to existing records at once and to corrections of them.
- **Grants.** Grants give access and restrictions subtract from it. A restriction neither changes nor revokes a grant. The approval screen counts restricted records among those that won't be shared, on the patient's device only.
- **Other clinics.** The device stops sending the record. A clinic that already has it applies the restriction as it applies a revocation: delete if unopened, seal if opened. A deleted copy cannot be reached in an emergency. A clinic without the record is told nothing, because the statement itself would reveal the record.
- **Lifting.** Sealed copies return. Deleted copies must be sent again if a grant still covers them. Today the wallet skips anything it already delivered under that grant.
- **Offline patient.** The device applies the choice immediately and queues it for each clinic. Until a clinic confirms, the app says clinicians there may still see the record. Statements may arrive twice or out of order with the same result.
- **New or lost device.** Restrictions stay in force through relinking. The new device can see and lift them.
- **Offline clinic.** Emergency access needs the clinic's node. The planned downtime packet leaves restricted data out, without saying so.
- **Patients without the app.** They cannot set a restriction themselves. A staff-recorded request is an open question.
- **AI agents.** They never see more than the clinician they assist, and never see emergency content.

---

## Proposed Increments

Each is one PR, in this order. Each updates its tests and verification recipe.

| # | Increment | Accepted when |
| --- | --- | --- |
| 1 | **Clinics honor restriction and lift on received records.** The node accepts both at any time, not only with a delivery. | Restricting an opened copy seals it, and an unopened copy is deleted. Lifting restores the sealed copy. Duplicate and out-of-order statements give the same result. The clinic's chart, delivery counts and admin export match those of a patient who never shared the record. |
| 2 | **Patients restrict one record from other clinics.** Set, view and lift in the app, with the warning. | A restricted record is never sent or announced through discovery. Offline choices apply on the device at once and reach clinics later. Lifting sends deleted copies again. The patient's view, backup and export are unchanged. |
| 3 | **Category, label and everything rules, for all clinics or one.** | A matching record signed while the phone is offline is covered. Overlapping rules keep a record hidden until the last is lifted. Changing a rule never exposes a record midway. |
| 4 | **One visibility check for a clinic's own records.** Chart, summary, visits, smart text, drafts, corrections and sign-off all use it. No visible change. | Existing tests pass unchanged. A test fails if a clinician route returns a record without the check. |
| 5 | **Emergency access to restricted records at the clinic.** | A physician with a reason can open a restricted sealed copy for the allowed time. Missing reason, wrong role, expiry and a second clinician are refused and logged. The patient sees who, when, why and what. A use that finds nothing is also disclosed. |
| 6 | **Clinic review and patient contact.** | Every use enters the queue and closes only with a recorded outcome. The reviewer sees no clinical content. An unreachable patient produces a contact task. |
| 7 | **Restriction inside the authoring clinic.** Needs the safety decision, and 5 and 6. | For two matching patients, one with a hidden record and one who never had it, every clinician view and error is the same. The chosen safety option and "no known allergies" rule work. Emergency access reaches the record. |
| 8 | **Restrict a named clinician.** | That clinician loses access on every route while colleagues keep it. Changing role does not restore it. |
| 9 | **Safety prompts on the patient's device** (option E, if chosen). | A new prescription that conflicts with a hidden record alerts the patient. Nothing sent to the clinic changes. |
| 10 | **Emergency access across clinics.** Needs its own design: no shared patient identifier exists, so a clinic cannot know where to ask. | A trusted second node releases records only for a justified request. Both clinics log it. The patient is told by both. |

### Where they could fit in the roadmap

A proposal only. The [roadmap](../roadmap.md) is unchanged and its order stays the same.

- **1–3:** in parallel with step 2, once two-node sharing works, and before step 3 brings shared history into prescribing.
- **4–8:** in step 4, "Exceptional access". Number 5 follows staff MFA from "Staff and audit" in the same step.
- **9:** after step 3's interaction checks.
- **10:** in step 4, which already includes emergency access across trusted nodes. It relies on the verified enrollment and key management due before step 3.

---

## Regulatory Context

- **EU, [Regulation (EU) 2025/327](http://data.europa.eu/eli/reg/2025/327) (EHDS).** Article 8 lets patients restrict health professionals' access to all or part of their data. Patients must be told of the risks, and providers must not see that a restriction exists. Article 11 allows access to restricted data where vital interests require it, with a log the patient can easily consult. Under Article 105 the regulation applies generally from March 26, 2027. Articles 3 to 15 apply from **March 26, 2029** for patient summaries, e-prescriptions and dispensations, and from **March 26, 2031** for imaging, lab results and discharge reports. Member States set the detailed rules and safeguards, so emergency rules will differ by country and must be configurable.
- **US, information blocking.** A patient's request not to share can fit the [Privacy exception](https://www.law.cornell.edu/cfr/text/45/171.202) (45 CFR 171.202(e)), which has its own conditions, including documenting the request. It must never limit the patient's own access.
- **US, 42 CFR Part 2.** Substance use disorder records covered by Part 2 need consent and a notice when disclosed. Enforcement began February 16, 2026, according to secondary sources. The `substance-use` label does not establish that a record is covered.

---

## Open Questions

**None of these is settled here.** Each needs a qualified legal or clinical answer for the region concerned.

### Regulatory

1. Does the EHDS right to restrict apply to the clinic that wrote the record, using it in its own chart, or only to access through EHDS services?
2. Can a patient refuse emergency access altogether? Which Member States will allow or require that?
3. Does "not visible to healthcare providers" also cover practice admins, privacy officers and the people who run the clinic's node? May an audit export show that something was left out?
4. Is a safety floor (option C) or a warning based on hidden data (options D and F) lawful under Article 8?
5. May the patient notice be delayed or shortened, for example to protect a clinician or another person? Who decides, and for how long?
6. How long must restriction, emergency access and review logs be kept in each region?
7. Which records are covered by 42 CFR Part 2, what notice must go with them, and what does its medical emergency exception require us to record?
8. How do restrictions affect required uses such as billing, public health reporting, court orders and claims against the clinic?
9. Must a clinic accept a restriction from a patient who does not use the app, and may staff record it? Who may restrict for a child or a person who lacks capacity?

### Clinical

10. Which safety option (A to F) should apply to allergies, active medications and interaction checks? May it differ by region?
11. What should happen when a clinician records "no known allergies" and the patient has hidden one?
12. May the clinician who wrote a record be prevented from seeing it, while remaining responsible for that care?
13. Who should have emergency access: physicians only, or nurses and covering clinicians too? Which reasons are valid, and is one hour right?
14. In an emergency, should the clinician see everything hidden, or first only allergies, medications and major conditions?
15. Should emergency access also reach records whose grant expired or was revoked, or copies that were deleted unopened?
16. Can information learned in an emergency be used in later care, and should a note based on it be restricted automatically?
17. Restriction covers whole records, so a visit note is hidden entirely or not at all. If it must reach parts of a note or patient summary, do we need finer records or the FHIR DS4P inline security label extension?
18. Does the risk warning make sense to patients, and should some restrictions prompt a conversation with a clinician first?
