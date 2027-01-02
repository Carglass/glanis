# Orders, Prescribing & Clinical In-Basket

## Why This Exists

A visit rarely ends when the patient walks out of the exam room. Clinicians order labs, imaging, and referrals, prescribe medications, review inbound results, answer refill requests, and coordinate follow-up with staff. Without a structured loop for orders, prescriptions, and follow-up tasks, results get missed, medication lists drift out of sync, and clinicians fall back to paper sticky notes and external portals.

Glanis’s goal is to close the clinical loop inside the workspace—starting with structured capture and portable output where permitted by local law, while leaving clean boundaries to plug in required regional electronic lab and prescribing networks.

---

## Orders & Results

### 1. Structured Order Entry
- **Lab orders:** Clinicians search coded orderable tests, link each order to one or more encounter diagnoses/indications, and place the order from the visit workspace.
- **Imaging & referral orders:** Clinicians create structured imaging and specialist referral orders with clinical indication and relevant chart context.
- **Order lifecycle:** Every order tracks status cleanly from `draft → placed → resulted → reviewed` (plus `cancelled`), so open orders never disappear without follow-up.
- **Universal day-one output:** Every order can produce a clean, printable or shareable requisition/order document immediately—so any clinic, in any country, can use Glanis before regional electronic lab or referral networks are integrated.
- **Electronic lab transmission:** Where a regional lab network adapter is enabled, lab orders transmit electronically and track delivery/error status directly on the order.

### 2. Inbound Results & Reconciliation
- **Automatic matching:** Inbound lab and imaging results match to the patient and originating order whenever possible, populating structured results in the chart.
- **Unmatched-result reconciliation queue:** Any inbound result that cannot be matched cleanly to a patient or order lands in a dedicated clinic reconciliation queue so nothing is silently dropped or misfiled.
- **Abnormal highlighting & audited review:** Abnormal and critical values are visually prominent. Clinicians explicitly review and acknowledge results, and every acknowledgement is attributed and audited.

---

## Prescribing & Medication Safety

- **Structured prescribing:** Clinicians initiate new prescriptions, renewals, dose changes, and cancellations using coded medications with clear sig/instructions, duration/quantity, and preferred pharmacy (when applicable).
- **Automatic medication list sync:** Prescribed and discontinued medications update the patient’s active medication list automatically—no double entry—and sync to the patient’s longitudinal record upon sign-off.
- **Medication safety checks:** At prescribe time, the system surfaces **drug–allergy** and **drug–drug** interaction warnings (evaluating both clinic-authored and patient-shared allergies/medications). Overriding a high-severity warning requires an explicit recorded reason.
- **Printable output + regional e-Rx:**
  - Where applicable law permits paper or printable prescriptions (including statutory downtime/exception cases), clinicians can generate a clean printable/portable prescription from the structured prescription record on day one.
  - Where applicable law mandates electronic prescribing for ordinary outpatient prescriptions (for example, Finland’s national Prescription service or Germany’s eRezept), ordinary prescribing requires the corresponding regional e-prescribing adapter to be enabled.
  - When a country-specific electronic prescribing adapter is enabled, prescriptions transmit electronically with live delivery status and surfaced transmission errors, and pharmacy selection uses the local directory.
- **Controlled substances (e.g., EPCS):** Deferred from the initial MVP due to country-specific identity-proofing and hardware-token mandates; added per jurisdiction through regional prescribing modules.

---

## Unified Clinical In-Basket

Clinicians and staff should not monitor four different queues to stay on top of follow-up care.

- **One operational inbox:** Inbound lab/imaging results requiring review, prescription refill requests, clinic follow-up tasks, unsigned-encounter reminders, and internal staff messages live in a single unified in-basket.
- **Explicit ownership & team pools:** Every item has an owner—either an individual staff member or a shared clinic pool (e.g., *Front Desk*, *Nursing / MA*, *Refills*)—and can be reassigned or routed with full visibility.
- **Status, filtering & aging:** Items track clear states (`open`, `in_progress`, `done`) and can be filtered and sorted by age, urgency/abnormality, type, and patient so overdue items stand out immediately.
- **Actionable workflows:**
  - Reviewing a result from the in-basket acknowledges it, optionally assigns a follow-up task and signs a note to the patient, and marks the item done in one flow.
  - Approving or denying a refill request directly triggers the corresponding prescription renewal (or denial notice) without re-keying medication details.

---

## Out of Scope Initially (P1+)

- Electronic transmission of imaging orders and specialist referrals (printable/faxable output first; electronic networks later).
- Prior authorization workflows.
- Clinical decision support beyond drug–allergy and drug–drug safety checks (e.g., preventive care-gap reminders, population registries).
- Controlled-substance electronic prescribing (EPCS) until country-specific identity-proofing compliance is integrated.
