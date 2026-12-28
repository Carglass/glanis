# Clinic Day & Encounters

## Why This Exists

A patient-centered EHR only succeeds if clinics choose to run their day in it ([vision.md](../vision.md), Principle 3). Today, small primary-care practices stitch together separate tools for scheduling, rooming, charting, and follow-up—leading to re-keyed data, unstructured notes, and delayed chart closure.

Glanis should let an ambulatory primary-care clinic run a full patient visit—from **booking** through **check-in, rooming, clinical documentation, orders/prescribing, and sign-off**—in one fast, cohesive workspace, with the **Encounter** acting as the clinical spine of the visit.

---

## Clinic Personas & Access Boundaries

A doctor’s office is operated by a care team, not solo clinicians. Access must follow least privilege while upholding [vision.md](../vision.md) Principle 4 (*only authorized clinicians author and sign medical records*):

| Persona | Primary Jobs | Clinical Access & Authorship Boundary |
| --- | --- | --- |
| **Front desk / receptionist** | Schedule appointments, register patients, assist with check-in (for unlinked or walk-in patients), initiate Patient App linking | Sees demographics, contacts, and scheduling data. No clinical record authoring and no routine access to clinical chart contents. |
| **Medical assistant / nurse (MA / RN)** | Room patients: capture vitals, perform medication reconciliation, review allergies, record reason for visit, handle assigned in-basket tasks | Can view relevant chart context and stage rooming/draft clinical inputs (or sign nursing/vital observations per clinic policy). Cannot sign clinician assessments, diagnoses, or prescriptions. |
| **Clinician (MD/DO/NP/PA)** | Review longitudinal chart, request outside history from patient, document visit, manage problems/meds/allergies, place orders & prescriptions, sign encounters, work in-basket | Full clinical chart access, authorship, electronic sign-off, consent requests, and accountable emergency (break-glass) access. |
| **Practice admin** | Manage staff accounts and roles, provider schedules, appointment types, note templates, and audit exports | Operational administration only. Cannot author or sign clinical records; clinical chart reads are not granted by default. |

*(Billing / RCM roles live in the separate billing module; see [billing-and-rcm.md](./billing-and-rcm.md).)*

---

## Core Workflows

### 1. Patient Registration & App Linking
- **Local clinic registry:** Front desk can create, edit, and search patients by name, date of birth, local medical record number (MRN), phone, or email.
- **Duplicate prevention:** Before creating a new patient record, the system warns on likely matches (such as name + date of birth, or matching contact info) to prevent split charts.
- **Privacy-preserving linking:** Local registration works even before a patient installs or links the Glanis Patient App. Linking the app is an explicit, patient-initiated step (e.g., at registration or check-in) that connects the clinic’s local chart to the patient’s sovereign record without introducing a global cross-clinic identifier.
- **A new clinic, not a shared roster:** A person seen at two clinics has a separate local registration at each; neither clinic can search or see the other's patients. When the front desk finds no match, the workspace says so in those terms, without hinting at any other clinic, and lets them register the patient in place. The patient can hand over their chosen details from the Patient App (an intake card) instead of spelling them out, then link the app and decide what history to share.

### 2. Scheduling & Check-In
- **Provider schedules:** Practice admins define recurring provider schedule templates, slot durations, and appointment types (e.g., new patient, follow-up, acute visit, physical).
- **Appointment booking & management (Patient App + front desk):**
  - **Via the Patient App:** A linked patient can browse available slots for clinic-permitted appointment types and book, reschedule, or cancel their own appointments directly from their app.
  - **Via the front desk:** Front desk can book, reschedule, cancel, and mark no-shows for any patient across day and provider calendar views. Every status change is recorded.
- **Patient self-check-in & front-desk check-in:**
  - **Via the Patient App:** A linked patient can check themselves in for a scheduled appointment directly from their app (e.g., on arrival or via a clinic check-in code), advancing the visit to an active `Encounter` (`arrived`) without waiting at the desk. Self-check-in can also let the patient confirm basic contact details, share their reason for visit, and review/approve any requested consent for outside records (such as allergies, medications, or recent labs) before rooming.
  - **Via the front desk:** Front desk can always check in any patient (including walk-ins or patients who have not linked the Patient App), creating the `Encounter` (`arrived`) linked to the appointment and clinician, and initiating app linking or consent requests when appropriate.

### 3. Rooming
- **Desktop and tablet usable:** Rooming must work cleanly on a desktop workstation or a tablet carried into the exam room.
- **Structured capture:** The MA/nurse records:
  - **Vitals** (BP, heart rate, temperature, respiratory rate, SpO₂, height, weight, with auto-calculated BMI).
  - **Medication reconciliation** (confirming each active medication as taking, stopped, or not taking as prescribed).
  - **Allergy review** (confirming or updating allergies, including an explicit *No Known Allergies* state).
  - **Reason for visit / chief complaint**, which automatically seeds the visit note.
- Completing rooming advances the encounter to `roomed` and signals to the clinician that the patient is ready.

### 4. Visit Documentation
- **Configurable templates:** Clinics can configure structured note templates (such as SOAP) by visit type so clinicians are not staring at a blank page.
- **Smart text & macros:** Clinicians can insert reusable clinical phrases and pull live patient data (vitals, active problems, medications, allergies, recent results) into the note without re-typing.
- **Inline chart maintenance:** Updating the problem list, allergies, or medications happens naturally inside the visit workflow rather than forcing context switches.
- **Draft autosave:** Work in progress autosaves reliably so navigation, brief network hiccups, or session timeouts never cause lost clinical documentation.

### 5. Sign-Off, Immutability & Addenda
- **Appointment vs. Encounter lifecycle:**
  - **Appointment lifecycle:** `scheduled → checked_in | cancelled | no_show` (no `Encounter` exists before check-in).
  - **Encounter clinical lifecycle:** `arrived → roomed → in_progress → signed | cancelled` (created when the patient checks in, either via the Patient App or front desk). An encounter abandoned before completion (for example, a patient who leaves without being seen) can be closed as `cancelled` with an attributed, audited reason—removing it from the unsigned-encounter tracker without signing a completed clinical visit.
  Billing or claim states are deliberately excluded from the clinical encounter lifecycle so clinical care remains decoupled from country-specific reimbursement workflows.
- **Pre-sign validation:** Signing is blocked if required clinical elements are missing (such as at least one coded diagnosis/assessment or mandatory clinic-configured fields).
- **Atomic sign-off into structured records:** Signing an encounter locks the visit note and atomically publishes the visit’s structured clinical outputs (vitals, new or updated problems, medications, allergies, procedures, care plan, and the clinical note) into their respective longitudinal categories and the patient’s feed.
- **Electronic signature & immutability:** Signing records the signer, credential/role, and timestamp. Once signed, clinical content cannot be edited in place.
- **Amendments & addenda:**
  - Signed encounter notes are supplemented via **append-only, attributed, timestamped addenda** while preserving the original signed text intact.
  - Longitudinal clinical entries (problems, medications, allergies) evolve via versioned corrections or explicit entered-in-error / wrong-patient retractions so history stays auditable.
- **One workspace per role:** The workspace shows each role its own day. Receptionists get the schedule, registration and check-in. Nurses get who to room next. Physicians get who is ready for them, and which visits to finish. Admins get setup, without patients. The side list holds today's patients in the order of what happens next; everyone else is one search away. Rare tasks stay out of the way of daily ones.
- **Unsigned-encounter tracker:** Clinicians and practice admins have a clear view of open, unsigned encounters sorted by age so charts close promptly.

---

## Out of Scope Here

- Inpatient admissions, emergency department tracking boards, and surgical/specialty-specific charting templates.
- Separate patient web portals (patient-facing scheduling, check-in, record access, and consent live in the Patient App rather than a separate clinic portal).
- Ambient AI drafting and other assistive agents (captured separately as optional, local, human-in-the-loop capabilities; see [ai-agents-and-assistance.md](./ai-agents-and-assistance.md)).
- Billing codes, insurance eligibility checks, and claim lifecycle states (handled separately on top of signed encounters; see [billing-and-rcm.md](./billing-and-rcm.md)).
