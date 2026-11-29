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

Categories are what discovery shows and what grants name ([ADR-0003](./0003-consent-discovery-and-grants.md)), so they set **how fine-grained consent can be**. Once grants exist in production that name categories, renaming or splitting a category means migrating patient consent. That makes the taxonomy expensive to change and worth deciding early.

[vision.md](../vision.md) principle 2 also requires records to stay meaningful to any provider, anywhere, through interoperability adapters (FHIR, International Patient Summary). A taxonomy that maps cleanly to those standards keeps the future adapters simple.

Some information is sensitive regardless of its clinical category (a mental health diagnosis is a "problem", an HIV test is a "result"). Folding sensitivity into categories would break both the clinical grouping and the standards alignment.

## Decision

### 1. Two independent axes

- **Category (exactly one per record):** *what kind of clinical information* this is. Drives discovery, grants and clinician UI grouping.
- **Sensitivity labels (zero or more per record):** *why this needs extra protection*. Drives the hidden-by-default discovery rule and the explicit opt-in within grants.

### 2. Initial categories, aligned with IPS sections

| Category ID | Covers | IPS section |
| ----------- | ------ | ----------- |
| `allergies` | Allergies and intolerances | Allergies and Intolerances |
| `problems` | Active problems and diagnoses | Problem List |
| `history` | Past illnesses and resolved problems | History of Past Illness |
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
| `encounters` | Encounter and clinical notes | *(no IPS section; Glanis-native)* |

`imaging` is split out of IPS "Results" because the vision gives it as an example of a separately requestable category, and because imaging has its own storage and delivery needs.

### 3. Initial sensitivity labels

`mental-health`, `sexual-reproductive-health`, `hiv-sti`, `substance-use`, `genetic`, `violence-abuse`.

- Labels are assigned by the authoring clinician, with suggestions based on codes (e.g. a psychiatric diagnosis code suggests `mental-health`). The patient can **add** labels to records in their copy to make sharing more restrictive. They can't remove a label the clinician set.
- A **category** is considered sensitive for discovery purposes if the category itself is inherently sensitive (`pregnancy`), or if all of the patient's records in it carry a label. The manifest rule in ADR-0003 applies at that level.

### 4. Versioning and governance

- The taxonomy lives in `packages/domain` ([ADR-0001](./0001-monorepo-layout.md)) as versioned data, with stable IDs. Display names are localized separately.
- Categories and labels can be **added** in a minor version. **Renaming, splitting or merging** one needs a new ADR, plus a migration that preserves the meaning of existing grants (a grant for a split category covers all the resulting categories).
- Adapters map categories to standard terminologies. The internal IDs are Glanis's own, and are not FHIR resource types or LOINC codes.

## Alternatives Considered

- **FHIR resource types as categories:** exact for interop, but too technical and uneven for patients (`Observation` covers vitals, labs and social history all at once).
- **Free-form or node-defined categories:** flexible, but grants would mean different things at different nodes, which undermines portability.
- **Sensitivity as extra categories (e.g. a `mental-health` category):** simpler to explain, but forces each record into either a clinical or a sensitivity bucket, and breaks the IPS mapping.
- **Fine-grained categories (e.g. by organ system or specialty):** more precise consent, but discovery and approval screens become overwhelming. We can add sub-categories later without breaking grants.

## Consequences

### Positive
- The patient approval UI is a short, understandable list.
- IPS export (phase 2) becomes mostly a mapping exercise.
- Sensitive data is protected regardless of where it falls clinically.

### Trade-offs & Risks
- Label accuracy depends on clinicians. A missed label exposes sensitive data under an ordinary grant. Suggestions based on codes reduce, but don't remove, this risk.
- What counts as sensitive varies by culture and jurisdiction. The initial label set is a baseline that localization adapters may extend.
- `encounters` (free-text notes) can contain anything, including sensitive content. It may need stricter defaults (e.g. treated as sensitive for discovery) once clinicians start using it. Revisit after first clinical feedback.

## Follow-ups

- Define the code-to-label suggestion rules for the initial terminologies.
- Decide whether `encounters` defaults to sensitive.
- Map categories to IPS/FHIR in the first interoperability adapter ADR.
