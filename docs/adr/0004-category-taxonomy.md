---
id: ADR-0004
title: Health Data Category Taxonomy and Sensitivity Labels
status: current
date: 2026-11-28
deciders: []
supersedes: null
superseded_by: null
tags: [data-model, consent, interoperability, taxonomy]
---

# ADR-0004: Health Data Category Taxonomy and Sensitivity Labels

## Context

Categories are what discovery shows and what grants name ([ADR-0003](./0003-consent-discovery-and-grants.md)). They therefore set **how fine-grained consent can be**. Once grants that name categories exist in production, renaming or splitting a category means migrating patient consent. That makes the taxonomy expensive to change and worth deciding early.

[vision.md](../vision.md) principle 2 also requires records to stay meaningful to any provider, anywhere, through interoperability adapters (FHIR, International Patient Summary). A taxonomy that maps cleanly to those standards keeps the future adapters simple.

Some information is sensitive whatever its clinical category: a mental health diagnosis is a condition, and an HIV test is a result. Folding sensitivity into categories would break both the clinical grouping and the alignment with standards.

## Decision

### 1. Two independent axes

- **Category (exactly one per record):** *what kind of clinical information* this is. It drives discovery, grants and how the clinician UI groups records.
- **Sensitivity labels (zero or more per record):** *why the record needs extra protection*. They drive what is hidden from discovery by default, and the explicit opt-in a grant needs to include them.

No category is sensitive in itself. Sensitivity is carried only by labels, so the two axes stay independent. Separately, each category has a `discoverableByDefault` flag. It is `false` only for `encounters` (§4), because free text can contain anything. The flag controls only the default discovery setting, not grant evaluation. A category can also be hidden by default because of its labels (§4). This is deliberately the case for `pregnancy`.

### 2. Records and encounters

A record is one categorized clinical entry: a diagnosis, a prescription, a result. A clinician documents a visit as an **encounter**. Signing off an encounter produces several categorized records (conditions, medications, results, and so on), plus at most one free-text note in `encounters`. Structured data therefore lands in its proper category instead of accumulating in free text.

### 3. Initial categories, aligned with IPS sections

| Category ID | Covers | IPS section |
| ----------- | ------ | ----------- |
| `allergies` | Allergies and intolerances | Allergies and Intolerances |
| `conditions` | Problems and diagnoses, with `clinicalStatus` (`active`, `resolved`, `inactive`) | Problem List / History of Past Illness |
| `medications` | Medication statements and prescriptions | Medication Summary |
| `immunizations` | Vaccinations | Immunizations |
| `procedures` | Procedures and surgery | History of Procedures |
| `results` | Laboratory results | Results |
| `imaging` | Imaging studies and reports | Results (imaging subsection) |
| `vitals` | Vital signs and measurements | Vital Signs |
| `devices` | Implants and medical devices | Medical Devices |
| `pregnancy` | Pregnancy status and history | Pregnancy |
| `social` | Social history and lifestyle | Social History |
| `functional` | Functional status, disabilities | Functional Status |
| `care-plan` | Care plans and recommendations | Plan of Care |
| `advance-directives` | Advance directives | Advance Directives |
| `encounters` | Free-text encounter and clinical notes | *(no IPS section; Glanis-native)* |

- **`conditions` is one category.** Active and resolved conditions are not split, because resolving a condition is a new version of the same record. Splitting them would move that record between categories and could hide the resolution from a grant. The IPS adapter projects records into the Problem List or History of Past Illness section by `clinicalStatus`.
- **`imaging` is separate from IPS Results**, because the vision names it as a category that can be requested on its own, and because imaging has its own storage and delivery needs.

### 4. Initial sensitivity labels

`mental-health`, `sexual-reproductive-health`, `hiv-sti`, `substance-use`, `genetic`, `violence-abuse`, and the per-record exclusion `patient-restricted`, which only the patient can apply.

- **Clinician labels** are set at sign-off, with suggestions based on codes (for example, a psychiatric diagnosis code suggests `mental-health`). `pregnancy` records get `sexual-reproductive-health` automatically. A label that was missed can be added later through a signed label assertion that doesn't amend the record ([ADR-0002](./0002-patient-custody-and-sync.md) §2).
- **Patient restrictions** are a separate overlay that the patient controls and signs. They add labels, or exclude a record entirely with `patient-restricted`. They never change the clinical record. They are mirrored only to organizations that already hold the record ([ADR-0002](./0002-patient-custody-and-sync.md) §1). A patient can't remove a label a clinician set.
- **Enforcement** uses the union of clinician labels and patient restrictions:
  - the patient app applies all of them before a record's first delivery, and sends the record's current restrictions with it. Restrictions are sent on their own only to organizations that already hold the record;
  - the receiving node applies clinician labels when records arrive, plus any restrictions mirrored to it ([ADR-0003](./0003-consent-discovery-and-grants.md) §5–6).
- **Default discovery rule:** a category is left out of the discovery manifest by default when either of these is true:
  - its `discoverableByDefault` flag is `false`, which is the case for `encounters`;
  - every record the patient holds in it carries a label or a restriction. Because every `pregnancy` record is labeled `sexual-reproductive-health`, `pregnancy` is **always hidden by default**. This is intended: the patient decides whether a clinic learns about a pregnancy. Pregnancy matters for drug safety, so when the patient approves `medications` while `pregnancy` stays hidden, the approval screen shows a warning about withheld records ([ADR-0003](./0003-consent-discovery-and-grants.md) §5).

  Otherwise the category appears, and only its unlabeled, unrestricted records are covered by an ordinary grant. The patient must select `encounters` themselves before it is included in a grant ([ADR-0003](./0003-consent-discovery-and-grants.md) §5).

### 5. Versioning and governance

- **Where the taxonomy lives:** in `packages/domain` ([ADR-0001](./0001-monorepo-layout.md)), as versioned data with stable IDs. Display names are localized separately. Grants record the taxonomy version they were issued under.
- **Additions:** new categories and labels can be added in a minor version.
- **Renames, splits and merges:** these need a new ADR and a migration that **never widens access**. Where a migration can't be shown to keep exactly the same records under a grant, the grant is narrowed and the patient is asked to re-approve.
- **Adapters:** adapters map categories to standard terminologies. Internal IDs are Glanis's own. They are not FHIR resource types or LOINC codes.

## Alternatives Considered

- **FHIR resource types as categories:** exact for interoperability, but too technical and uneven for patients (`Observation` covers vitals, labs and social history at once).
- **Free-form or node-defined categories:** flexible, but grants would mean different things at different nodes, which undermines portability.
- **Sensitivity as extra categories (for example, a `mental-health` category):** simpler to explain, but forces each record into either a clinical bucket or a sensitivity bucket, and breaks the IPS mapping.
- **IPS Problem List and Past Illness as two categories:** mirrors IPS directly, but makes a condition change category when it resolves (see §3).
- **Finer categories (for example, by organ system or specialty):** more precise consent, but discovery and approval screens become overwhelming. Sub-categories can be added later without widening grants.

## Consequences

### Positive
- The patient's approval screen is a short list they can understand.
- Exporting to IPS in phase 2 becomes mostly a mapping exercise.
- Sensitive data is protected wherever it falls clinically, and patients can restrict individual records that no label fits.

### Trade-offs & Risks
- Label accuracy depends on clinicians. A missed label exposes sensitive data under an ordinary grant until it is corrected. Code-based suggestions and later label assertions reduce this risk but don't remove it.
- What counts as sensitive varies by culture and jurisdiction. The initial label set is a baseline that localization adapters may extend.
- Withholding labeled records from a granted category can leave a clinician with an incomplete picture, for example a missing medication. [ADR-0003](./0003-consent-discovery-and-grants.md) §5 requires both the approval UI and the clinician UI to make this visible.

## Follow-ups

- Define the rules that suggest labels from codes in the initial terminologies.
- Map categories to IPS/FHIR in the first interoperability adapter ADR.
