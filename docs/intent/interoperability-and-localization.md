# Interoperability & Localization (US & EU)

## Why This Exists

Healthcare is simultaneously **global** (patients travel, relocate, and see clinicians across systems and borders) and **deeply local** (prescribing networks, lab exchanges, drug dictionaries, languages, privacy statutes, and billing rules differ sharply between the US, EU member states, and the rest of the world).

To serve doctor’s offices in **both the US and the EU** without collapsing into a single-country monolith, Glanis draws a strict product boundary between:
1. **The borderless Clinical Core** (patient-owned longitudinal record, encounters, charting, consent, audit).
2. **Composable Clinic Modules** (operational capabilities—including separate encounter-based billing/RCM—that can be adopted or swapped per practice).
3. **Regional & External Adapters** (external standards, national health networks, drug/terminology content, and local clearinghouses or exchanges).

---

## Buy / Integrate Rather Than Build

Glanis will **not** build commodity healthcare infrastructure networks. Where a clinic needs regulated external connectivity, Glanis integrates with established vendors and national exchanges through clean adapter boundaries:

| Capability | Product Stance | US & EU Examples |
| --- | --- | --- |
| **Electronic prescribing networks** | Integrate regional e-Rx vendors or national e-prescription gateways; never build our own pharmacy network. | **US:** e-Rx network vendors; **EU:** national e-prescription services (e.g., eRezept, Ordonnance Numérique, eHDSI MyHealth@EU). |
| **Drug databases & interaction engines** | License/integrate established clinical drug knowledge bases (often bundled with regional e-Rx) rather than curating interactions in-house. | **US:** commercial drug/interaction databases; **EU:** national medicinal product & interaction registries. |
| **Lab networks** | Integrate commercial lab networks or national lab exchanges; handle inbound result matching and reconciliation inside Glanis. | **US:** commercial lab exchange networks; **EU:** regional/national lab messaging gateways. |
| **Terminology content** | Consume open and licensed standard code sets through a pluggable terminology boundary. | International baseline (LOINC, SNOMED CT, ICD-10/11, UCUM) + **US** (ICD-10-CM, RxNorm, CPT/HCPCS) and **EU** (ATC, national drug & act catalogs). |
| **External clinical sharing** | First-party interoperability adapters so patients and clinics can exchange records with non-Glanis systems anywhere in the world. | **Global / EU:** International Patient Summary (IPS) & EHDS-aligned exchange; **US:** US Core patient summary & clinical data exchange. |
| **Clearinghouses & billing networks** | Always integrated via the separate RCM/billing module or external PM export—never embedded in the clinical core. | See [billing-and-rcm.md](./billing-and-rcm.md). |

---

## Billing Separation

Billing and minimal Revenue Cycle Management are intentionally kept separate from the clinical core and anchored on signed `Encounter` records. See [billing-and-rcm.md](./billing-and-rcm.md) for the full billing product intent, US/EU coverage models, and external Practice Management export boundary.

---

## Localization Axes

To make Glanis deployable across the US, EU member states, and beyond without forking the product, localization spans five explicit product axes:

1. **Language & clinical UI translation:** Clinician workspace, Patient App, and patient-facing summaries localized independently of underlying coded concepts (supporting multilingual care across borders).
2. **Measurement units:** Display and entry in metric (EU) or US customary (US) units while keeping underlying measurements unambiguous.
3. **Clinical terminologies & drug registries:** International clinical baseline paired with local diagnosis, procedure, and medication catalogs.
4. **Regulatory & privacy rules:** Configurable retention periods for sealed/medico-legal records, rules on when results and imaging reports reach the patient, audit retention windows, and local legal compliance requirements (**US:** HIPAA Security/Privacy Rules & information blocking; **EU:** GDPR, national health-data hosting rules, and EHDS portability expectations).
5. **Document & print formats:** Country-appropriate templates for printed prescriptions, lab requisitions, referral letters, invoices/superbills, and patient visit summaries (e.g., Letter vs. A4, required clinician/practice identifiers).

---

## First Post-MVP Interoperability Priority (P1)

- **Document & fax intake and indexing:** Primary-care clinics in both the US and EU still receive a high volume of outside consult notes, discharge summaries, and diagnostic PDFs via fax, secure mail, or scan. Inbound document capture, patient matching, categorization, and clinician review routing is the **highest-priority P1 workflow** after the core clinic day is working.
- **Legacy chart migration:** Pragmatic structured import (such as standardized clinical summary documents) so a pilot clinic transitioning from an incumbent EHR does not have to re-type every patient’s history manually.
- **Multi-location practices:** Supporting practices operating across multiple physical offices (per-location schedules, exam rooms, and local institutional identifiers) once single-location clinics run smoothly.
