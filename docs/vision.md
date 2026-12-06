# Glanis Vision & Founding Intent

## Mission

Glanis is an open-source Electronic Health Record (EHR) system designed to be **patient-centered rather than provider-centered**, while delivering **modern, clinician-grade UX** to the healthcare professionals who use it every day.

As a patient, you should control access to your medical data and be able to share critical health information with any provider, in any country. As a provider, you should have a fast, clear, trustworthy clinical workspace built around care rather than administrative friction.

---

## Core Principles

### 1. Patient-Centered Data Ownership & Consent-Driven Discovery
Traditional EHRs anchor the medical record to an institution, leaving patient history fragmented across clinics and vendors. Glanis flips the anchor of truth: **the patient is the sovereign hub of their longitudinal medical record**, controlling who can access what information, and for how long.

To make selective disclosure practical in real clinical care, the distributed system can let a new provider on a patient's care team see **what categories of information exist** for that patient (for example, that allergies or imaging records are on file) without exposing the underlying details—allowing the provider to request specific items directly, which the patient can approve or decline from their app.

### 2. Borderless, Provider-Agnostic Portability
Medical care does not stop at institutional or national borders. Patients must be able to share important medical data with **any provider, in any country**—even when the receiving clinician does not run Glanis, uses different clinical software, or operates under a different healthcare system and language.

Between Glanis nodes and the patient app, the system can use purpose-built, ergonomic native sharing mechanisms. When communicating with external systems or non-Glanis providers, **interoperability adapters** handle standards conversion and exchange.

### 3. Patient-Owned, Provider-Operated (Modern Clinical UX)
Personal Health Records often fail because they treat clinicians as an afterthought or burden patients with maintaining clinical data. In Glanis, **providers remain the primary daily users of the system**. Modern UX—low click fatigue, clear longitudinal summaries, fast documentation, and high clinical signal—is a first-class requirement so clinicians adopt the system on its own merits.

### 4. Decentralized & Distributed Dual-Custody
Glanis avoids a single centralized medical database:
- **Provider Nodes:** Clinics and healthcare providers own and operate nodes holding their patients' clinical records, preserving institutional autonomy, local data residency, and medico-legal retention.
- **Patient Local App:** Patients hold their own longitudinal copy of their medical data locally on their device, ensuring availability and portability across providers and borders.
- **Share-Time Reconciliation & Verification:** When a patient shares data with a provider, records originating from multiple sources are **reconciled** into a coherent clinical view and **verified** at the time of sharing.
- **Pragmatic Authorship & Trust:** Only authorized clinician/provider accounts can create clinical health records—non-clinician users cannot author medical records. Beyond enforcing proper authorship within the system, Glanis intentionally does not attempt to solve global institutional trust or cross-border medical licensing verification; in real clinical practice, receiving doctors value shared history as crucial context and order confirmatory tests when needed.

### 5. Accountable Emergency ("Break-Glass") Access
Patient safety comes first in an emergency. Break-glass access is permitted when necessary, provided that:
- Every emergency access event is **strictly logged** in a tamper-evident audit trail.
- The patient is **clearly informed *a posteriori*** of who accessed their data, when, what was viewed, and under what justification.

### 6. Purpose-Built Core, Composable Modules & Adapters
The long-term goal is a **complete EHR**, achieved without collapsing into an unmaintainable monolith:
- **Medical Data Core:** A purpose-built internal storage and data model designed for efficiency and modern clinical UX—covering the longitudinal medical record, authorship controls, consent and discovery requests, reconciliation, audit logging, and core clinical workflows.
- **Composable Modules:** Operational and clinical capabilities around the core (e.g., scheduling, lab orders/results, e-prescribing, imaging, specialty workflows, billing) built as independent modules.
- **Adapters for Interoperability & Internationalization:** Dedicated adapter boundaries translating between Glanis's internal model and external health standards/networks (e.g., HL7 FHIR, IPS, HL7 v2, national health exchanges), as well as clinical localization (terminologies, drug registries, measurement units, languages, and local compliance rules).

### 7. Open Source by Design
Being open source is foundational to the mission, not incidental: it prevents vendor lock-in, makes privacy and security guarantees auditable, and enables global communities to build modules and local adapters for their countries.

### 8. Local, Patient-Controlled, Human-in-the-Loop AI
Glanis is designed to explore how assistive AI agents can meaningfully reduce administrative burden and clarify complex health information for clinicians, clinic staff, and patients alike—without compromising privacy, sovereignty, or clinical accountability:
- **Local inference only:** AI runs on locally deployed, self-hosted or on-device models inside the clinic’s or patient’s own trust boundary—never shipping protected health information to remote third-party model APIs.
- **Patient-controlled & audited access:** Patients control whether clinic AI agents may access their health data, and every agent read is logged in the tamper-evident audit trail and surfaced to the patient alongside clinician accesses.
- **Human-in-the-loop & assistive:** Agents may summarize, draft, extract, triage, and explain with verifiable citations back to source records, but never sign or silently mutate the medical record.
- **Strictly optional:** Every core clinical and patient workflow must remain fast and complete with AI turned off.

---

## Conceptual Architecture

```mermaid
flowchart TB
    subgraph Patient["Patient Side"]
        App["Patient Local App<br/>(Local Longitudinal Copy & Consent Control)"]
    end

    subgraph Network["Decentralized Provider Nodes"]
        NodeA["Provider Node A<br/>(Clinic / Hospital)"]
        NodeB["Provider Node B<br/>(Another Clinic / Country)"]
    end

    subgraph NodeArch["Inside a Glanis Provider Node"]
        Core["Medical Data Core<br/>(Native Storage, Authorship, Consent, Reconciliation, Audit, Core UX)"]
        Modules["Modular EHR Extensions<br/>(Scheduling, Rx, Labs, Imaging, Billing, ...)"]
        Adapters["Interoperability & i18n Adapters<br/>(FHIR, IPS, Coding Systems, Units, Local Exchanges)"]
        Core --- Modules
        Core --- Adapters
    end

    App <-->|"Selective Sharing, Requests,<br/>Reconciliation & Verification"| NodeA
    App <-->|"Cross-Border Sharing,<br/>Reconciliation & Verification"| NodeB
    NodeA -.->|"Native Node Exchange<br/>(Consent, Discovery, or Logged Break-Glass)"| NodeB
```

---

## Trajectory

1. **Foundation (Core):** Establish Glanis's native internal medical data model, provider authorship rules, consent/discovery/sharing and reconciliation flows, break-glass audit logging, and a clean clinician + patient UX.
2. **Interoperability & Localization (Adapters):** Build adapters for external standards and cross-border sharing (e.g., FHIR / International Patient Summary, terminology and unit adapters) so records remain meaningful to *any* provider, anywhere.
3. **Complete EHR (Modules):** Incrementally expand around the core with modular practice and clinical capabilities while keeping the core focused and replaceable at the edges.
