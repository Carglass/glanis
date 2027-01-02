# Structured Clinical Record & Chart Experience

## Why This Exists

Free-text clinical records look fast at first but fail both sides of Glanis’s mission: clinicians cannot quickly scan a longitudinal history or run safety checks, and patients cannot carry meaningful, machine-readable health data across providers and borders.

Glanis captures clinical facts as **structured, coded data from day one**—no retrofit later—while presenting clinicians with a fast, high-signal longitudinal workspace that cleanly unifies the clinic’s own records with history shared by the patient.

---

## Structured Clinical Domains

Every clinical fact lands in its proper longitudinal category rather than being buried inside free-text encounter notes:

| Domain | Required Structured Capture |
| --- | --- |
| **Vitals** | Blood pressure, heart rate, temperature, respiratory rate, SpO₂, height, weight, and derived BMI, each with explicit measurement units and timestamp. |
| **Problems / conditions** | Coded diagnosis or clinical condition, clinical status (`active`, `resolved`, `inactive`), onset/resolution dates, and priority/relevance to an encounter. |
| **Allergies & intolerances** | Coded drug or substance (or structured non-drug allergen), reaction, severity, status, and an explicit coded **No Known Allergies (NKA)** state—distinguishing "reviewed and none" from "not yet asked". |
| **Medications** | Coded medication, dose, route, frequency, start/stop dates, prescriber/source, and reconciliation status (`active`, `stopped`, `not taking`). |
| **Procedures** | Coded clinical procedures performed during or outside the clinic, with date and performer. |
| **Results & imaging** | Structured numeric or coded lab observations with reference ranges and abnormal flags; imaging study metadata and diagnostic reports. |
| **Clinical notes** | Templated encounter narratives (e.g., SOAP) that remain separate from structured facts so patients can share core safety data (allergies, meds, problems) without exposing free-text notes by default. |
| **Sensitivity tagging** | Clinicians assess each record and apply sensitivity labels (e.g., mental health, sexual/reproductive health, substance use, genetic) at sign-off, assisted by code-based suggestions, before the record is shared. An outside laboratory result gets every label of its order, those the laboratory states and those its codes suggest. Labels added later are corrections and cannot retroactively protect records already shared. |

### Sensitivity labels as HL7 security labels

So labels keep their meaning outside Glanis, each one maps to a standard HL7 code that FHIR carries in `meta.security`. The mapping and its helper, `securityCodings`, sit beside the label definitions in [taxonomy.ts](../../packages/domain/src/taxonomy.ts). There is no FHIR export yet.

| Glanis label | [HL7 ActCode](https://terminology.hl7.org/CodeSystem-v3-ActCode.html) | Fit |
| --- | --- | --- |
| `mental-health` | `MH` | Direct. |
| `sexual-reproductive-health` | `SEX` | Direct. |
| `hiv-sti` | `STD` | Never `HIV` from the label alone, because that would wrongly signal HIV on another infection's record. Adding `HIV` when the record's own code is HIV-specific is still to do. |
| `substance-use` | `SUD` | HL7 defines it for alcohol and drug use disorders. Laws such as 42 CFR Part 2 are not inferred. |
| `genetic` | `GDIS` | Narrower than the label: HL7 defines it for genetic disease and does not mention carrier status or ancestry. |
| `violence-abuse` | `SDV` | Centres on sexual and domestic violence. |
| `patient-restricted` | `PRS` | Internal and audit use only. |

- **Confidentiality:** each record also gets one [HL7 confidentiality level](https://terminology.hl7.org/CodeSystem-v3-Confidentiality.html): `R` (restricted) with any label, otherwise `N` (normal). `V` (very restricted) is never derived. HL7 names abuse and patient-requested restriction among its examples, but the [FHIR security labeling guide](https://hl7.org/fhir/uv/security-label-ds4p/security_labeling_conceptual_structure.html) treats it as a case-by-case decision.
- **Patient restrictions stay hidden:** under [Article 8 of the EU health data space regulation](https://eur-lex.europa.eu/eli/reg/2025/327/oj), healthcare providers must not see that a patient restricted access. An export must withhold the restricted record, not send it labelled `PRS`.

---

## Borderless Terminology Strategy (US & EU Ready)

Glanis must work smoothly across both the **US and the EU** (and beyond) without hardcoding any single nation’s drug or billing code sets into the core:

- **Coded entry, not free text:** Problems, medications, allergies, vitals, diagnoses, and orders are selected through fast terminology search rather than uncoded text fields (with controlled escape hatches only where no code exists, clearly marked as uncoded).
- **International clinical baseline:** The core relies on globally portable clinical terminologies for cross-border meaning (LOINC for labs/vitals, SNOMED CT and ICD-10/ICD-11 for conditions/problems, and UCUM for units).
- **Pluggable regional code sets:**
  - **US:** ICD-10-CM for encounter diagnoses, RxNorm for medications, and CPT/HCPCS (in the separate billing module) for procedures/visits.
  - **EU:** National ICD-10 editions / ICD-11, SNOMED CT / IPS value sets, ATC and national medicinal product dictionaries for medications, and national act/tariff catalogs (in the separate billing module).
- **Unit localization:** Measurements are stored unambiguously with units and displayed in the clinic’s and patient’s preferred unit system (metric in the EU, US customary or metric in the US) without loss of precision.

---

## Longitudinal Chart Summary UX

When a clinician opens a patient’s chart, they need clinical situational awareness on **one screen** without hunting across tabs:

- **Unified clinical snapshot:** Active problems, active medications, allergies (or explicit NKA), most recent vitals, recent abnormal or unreviewed results, and recent encounters—all scannable at a glance.
- **Local + patient-shared history together:** Records authored by the clinic and records shared by the patient from other organizations appear in the same coherent clinical workspace, with **clear provenance** showing where each fact came from and when it was last synced.
- **Consent transparency & safety:**
  - The workspace always makes clear that patient-shared history reflects what the patient consented to share and **may be incomplete**—without ever leaking whether specific records were withheld.
  - Viewing metadata lists of received records stays lightweight; opening full received clinical content is explicit so patient privacy and retention commitments remain meaningful.
  - When a linked patient has relevant external categories available in their discovery manifest (e.g., lab results or medications from another clinic), the clinician can request access directly from the chart.
- **Clean longitudinal views:** Default views show only current, valid clinical entries; superseded versions and entered-in-error markers remain inspectable in history without cluttering active care.

---

## Patient Sync & Release Expectations

Because Glanis’s Patient App is a first-class longitudinal replica rather than a secondary portal:

- **Automatic sync on sign-off (and unlinked patients):** Sign-off always proceeds normally whether or not the patient has linked the Patient App. For linked patients, signed clinical outputs flow to the patient’s device automatically so they leave the visit with an up-to-date, verifiable record of their vitals, problems, medications, allergies, and visit summary. When an unlinked patient links the app later, their previously signed clinic records become available to sync.
- **Laboratory result release:** Laboratory results reach the patient automatically, whether or not a clinician has reviewed them. There is no clinic-wide hold.
  - **Individual holds:** A physician may hold the results of one patient, one order or one result, with a recorded reason. The hold is audited and lasts until a physician lifts it. In the US, a blanket delay for review does not meet the information-blocking [Preventing Harm exception](https://www.ecfr.gov/current/title-45/subtitle-A/subchapter-D/part-171/subpart-B/section-171.201), which needs an individual determination. In the EU, [Article 3 of the EU health data space regulation](https://eur-lex.europa.eu/eli/reg/2025/327/oj) leaves only limited delays to national law.
  - **Later versions:** Once the patient has a result, its final and corrected versions follow automatically unless a physician sets a new hold on that result or its order.
  - **Uncertain identity:** A result whose patient or order did not match stays hidden from every patient until a physician resolves it. The normal rules apply from then on.
  - **Notes about a result:** A physician may sign a note to the patient when they acknowledge a result. The note follows the holds on that result. If the laboratory later replaces or withdraws the result, the signed note stays as it was and is flagged to its author, until a physician signs a new note or records why none is needed. If a hold still kept that note from the patient, it is never released.
  - **Patients without the app:** A note to a patient whose app is not linked, or was revoked, also gives a colleague the task of telling them. Each attempt is recorded, and the task ends once the patient is reached or a physician records why to stop trying. The note still reaches the app if the patient links it later.
  - **Cancelled results:** A result its laboratory cancels shows as cancelled at once on the chart and, if the patient has it, in their app. The withdrawn values stay readable, and the result needs a physician's review again. No hold keeps the cancellation from a patient who has the result.
- **Imaging release:** Each clinic chooses whether imaging reports reach the patient on sign-off or wait briefly for a clinician's review, subject to local law.
- **Correction propagation:** Content-bearing amendments flow to the patient’s device and only to clinics holding an active covering grant. Content-free status notices (supersession, entered-in-error markings, and wrong-patient retractions) propagate to the patient’s device and to any clinic holding a copy of the record, even after a grant expires or is revoked.
