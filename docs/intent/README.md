# Glanis Product Intent

This directory holds **product intent documents** for Glanis. Together with [vision.md](../vision.md), they define *who* we are building for, *what* a real clinic and its patients need to accomplish, *which* product principles constrain our design, and *where* boundaries sit between the core product, composable modules, and regional adapters.

## How Intent Relates to the Rest of the Docs

| Directory | Purpose | Audience & Cadence |
| --- | --- | --- |
| [vision.md](../vision.md) | Founding mission, core principles, and long-term topology | Stable north star |
| **`docs/intent/`** | **Product intent:** personas, clinical workflows, capabilities, boundaries, and success criteria | Evolves as product understanding matures |

Intent documents deliberately avoid prescribing storage schemas, transport protocols, or implementation frameworks. Those choices are made in the code and the pull requests that implement it, grounded in the product requirements captured here.

## Target Product Scope

Glanis starts with **ambulatory primary care** (small outpatient practices, roughly 1–10 clinicians) designed to work across **both the US and the EU** (and stay borderless beyond them). The goal is for a doctor’s office to run an entire patient day in one coherent clinical workspace without paper fallback—while staying true to Glanis’s founding principles:

- **Patient-centered ownership & consent** (the patient holds a portable longitudinal copy via the Patient App, not a bolted-on portal).
- **Clinical core first, billing separate** (the core focuses on capturing structured medical data; billing and minimal RCM live in a separate module anchored on signed encounters).
- **Borderless by default (US & EU ready)** (no single country’s billing system, payer network, or regulatory regime baked into the clinical core—regional networks, terminologies, and compliance plug in at the edges).
- **Provider-grade daily UX** (fast, structured, low-click workflows clinicians adopt on their own merits).
- **Local, patient-controlled assistive AI** (optional self-hosted/on-device AI agents accelerate workflows for clinicians, staff, and patients under explicit patient consent, full auditability, and human-in-the-loop sign-off).

## Index

| Document | Scope |
| --- | --- |
| [clinic-day-and-encounters.md](./clinic-day-and-encounters.md) | Clinic personas & access boundaries, patient registration & app linking, scheduling, check-in, rooming, visit documentation, the encounter spine, sign-off, and addenda. |
| [structured-clinical-record.md](./structured-clinical-record.md) | Structured, coded clinical data from day one (vitals, problems, allergies, medications, notes), US & EU terminology strategy, unified chart summary UX, and patient release expectations. |
| [orders-prescribing-and-in-basket.md](./orders-prescribing-and-in-basket.md) | Lab/imaging/referral orders, prescribing & medication safety, inbound results & reconciliation, audited acknowledgement, and the unified clinic in-basket. |
| [billing-and-rcm.md](./billing-and-rcm.md) | Separate, encounter-based minimal RCM: coverage/entitlement tracking, charge capture, biller queue, US/EU claim or invoice output, and external PM export. |
| [ai-agents-and-assistance.md](./ai-agents-and-assistance.md) | Optional, strictly local, patient-controlled assistive AI agents for clinicians, clinic staff, and patients—with human-in-the-loop authorship, citations, and auditability. |
| [interoperability-and-localization.md](./interoperability-and-localization.md) | Buy-vs-build external networks, US & EU cross-border sharing, P1 document/fax intake, and regional localization axes. |
| [clinic-operations-and-reliability.md](./clinic-operations-and-reliability.md) | Clinic security hygiene (US & EU compliance expectations), audit transparency, break-glass & medico-legal access, downtime continuity, responsiveness budgets, and pilot success criteria. |
| [patient-restriction-and-emergency-access.md](./patient-restriction-and-emergency-access.md) | Proposal: patients hiding records from clinicians, clinical safety trade-offs, audited emergency access, delivery increments, and open regulatory and clinical questions. |
