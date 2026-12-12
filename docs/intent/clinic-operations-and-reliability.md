# Clinic Operations, Safety & Reliability

## Why This Exists

A clinic cannot trust an EHR with live patients unless it is fast during a busy morning schedule, safe under edge cases, auditable for regulators and patients alike, and resilient when the network or a third-party integration misbehaves. This document captures the operational bar Glanis must meet before a real doctor’s office runs on it.

---

## Security, Privacy & Accountability

- **Strong clinic authentication:** All clinic staff authenticate with multi-factor authentication (MFA) and automatic session timeouts appropriate for shared exam-room workstations.
- **No lingering clinical data on shared browsers:** Clinical data must not persist on shared clinic workstation browsers after logout or session timeout.
- **Strict organizational isolation (with documented exceptions):** Whether a node serves a single clinic or hosts multiple independent practices, organizations are strictly isolated by default and cannot view or infer another organization’s patients, records, or activity without explicit patient consent—except through the two documented, justified, and audited pathways below (each with *a posteriori* patient disclosure): emergency break-glass access when a patient cannot consent, and non-emergency medico-legal review of previously accessed, sealed received records after consent revocation or expiry.
- **Tamper-evident auditability & export:** Every clinical read, write, consent event, sign-off, and administrative access is recorded immutably. Practice admins can export audit logs by patient or staff member for compliance reviews, and patients receive transparent access activity in their Patient App.
- **Accountable emergency ("break-glass") & medico-legal access:**
  - In a clinical emergency, authorized clinicians can invoke break-glass access with a mandatory stated justification.
  - Access to sealed received records for legitimate medico-legal review follows the same justified, audited pathway.
  - Every such access is prominently logged and transparently disclosed to the patient *a posteriori* ([vision.md](../vision.md), Principle 5).
- **Regulatory readiness (US & EU):** Support clinic compliance with both **US** expectations (HIPAA Security/Privacy controls, audit retention, information-blocking release rules, vendor BAAs) and **EU** expectations (GDPR data-subject transparency, local data residency via self-hosted nodes, national health-data retention rules, vendor DPAs).
- **Vendor governance:** Any third-party integration that touches protected health information operates under appropriate legal agreements (BAA / DPA) for the clinic’s jurisdiction.

---

## Operational Continuity & Reliability

- **Clinic-hours availability:** Target **99.9% monthly availability** during clinic operating hours so schedules and charts stay dependable.
- **Backup & disaster recovery:** Clinics need point-in-time recovery, documented recovery-point and recovery-time objectives (RPO/RTO), and regularly tested restore procedures—both for clinic nodes and for patient-controlled wallet backups.
- **Downtime continuity:** Even if the node or internet connection goes down mid-day, the clinic must not grind to a halt. Glanis should support a **read-only / printable daily downtime packet** (the day’s schedule and concise chart summaries for scheduled patients) so care can continue safely during an outage.
- **Integration observability:** When external lab, e-Rx, or document adapters are connected, clinic admins and operators must have clear visibility into message delivery states (`sent`, `acknowledged`, `failed`) so failed orders or prescriptions are caught and retried rather than silently lost.

---

## Clinical UX & Performance Budgets

Speed and clarity are clinical safety features, not polish:

- **Low click fatigue:** Common clinic actions (opening a chart, recording vitals, adding a problem, signing a routine follow-up) should feel immediate and keyboard-friendly.
- **Responsiveness targets:**
  - Opening a patient chart summary: **< 2 seconds (p95)**.
  - Terminology / code search (diagnoses, medications, labs): **< 300 ms (p95)**.
- **Device ergonomics:** Desktop-first for clinician charting and front-desk scheduling; rooming workflows cleanly usable on tablets in the exam room.

---

## Pilot Success Criteria

Glanis’s ambulatory clinic MVP is ready when a real primary-care pilot clinic can achieve:

| Metric | Target |
| --- | --- |
| **Full clinic days with no paper fallback** | 1 pilot clinic running for 4 consecutive weeks |
| **Encounters signed same day** | ≥ 80% |
| **Unmatched inbound lab results** *(when lab adapter active)* | < 2% |
| **Clean clinical handoff to billing / PM** | Zero manual re-keying of coded diagnoses or procedures from signed encounters |
| **Clinician time in EHR per visit** | Baseline measured at launch and tracked to trend downward |
| **Patient longitudinal custody** | Linked patients receive verifiable, structured visit updates automatically after encounter sign-off |
