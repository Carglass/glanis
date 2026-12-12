# AI Agents & Clinical Assistance

## Why This Exists

Running a clinic involves heavy cognitive and administrative friction: synthesizing years of multi-clinic history before a 15-minute visit, drafting structured encounter notes, extracting facts from incoming PDFs or faxes, triaging in-basket queues, and helping patients make sense of dense medical terminology—often across languages.

Glanis aims to explore how **assistive AI agents** can meaningfully improve the EHR experience for **clinicians, clinic staff, and patients**—while honoring Glanis’s founding guarantees around privacy, patient sovereignty, authorship, and auditability ([vision.md](../vision.md), Principle 8).

---

## Core Product Principles

1. **Strictly local / self-hosted models (no remote models):**
   - Protected health information never leaves the clinic’s own node/infrastructure or the patient’s own device to call third-party cloud LLM APIs.
   - Glanis stays **model-agnostic** at the product level and targets locally deployable, open-weights models that a clinic or patient can operate inside their own trust boundary.
2. **Patient-controlled & audited AI access:**
   - **Explicit patient control:** AI access is governed by patient consent rather than bundled silently with human access:
     - For **patient-shared received records**, a patient explicitly decides whether a grant permits clinic AI agents to read those categories.
     - For **clinic-authored records**, patients can grant or revoke permission for the clinic’s AI agents to process their chart.
     - On the **patient’s own device**, patient-facing AI runs locally under the patient’s direct control.
   - **Never wider than the invoking user:** An AI agent invoked by a staff member or clinician operates strictly within that user’s existing permissions and active grants.
   - **First-class auditability:** Every AI agent read is logged distinctly in the tamper-evident audit trail—recording who invoked the agent, which agent ran, which records/categories were read, and for what purpose—and appears transparently in the patient’s activity feed.
   - **No silent background sweeps:** Agents only access received patient-shared records on explicit invocation, never silently in the background (so AI never unexpectedly triggers retention/sealing on records a clinician did not ask to inspect).
3. **Human-in-the-loop authorship:**
   - Agents **draft, summarize, extract, triage, and explain**—they **never sign** or silently alter clinical records ([vision.md](../vision.md), Principle 4).
   - Every AI-produced note, coded entry suggestion, or extracted record enters as a clearly marked **AI-assisted draft** that a qualified human must review and sign before it becomes part of the permanent medical record.
4. **Verifiable provenance & citations:**
   - Summaries, chart syntheses, and extracted drafts must link back to their underlying source records with clickable citations so clinicians and patients can verify claims directly.
   - If a cited source later becomes unavailable due to patient revocation, sealing, or deletion, the summary or draft must clearly show that the source is unavailable and cannot be verified in one step—and citations must never reveal sealed or deleted content.
5. **Assistive & workflow AI only:**
   - Scope is intentionally limited to **assistive and workflow capabilities** (documentation, synthesis, extraction, triage, translation, plain-language explanation).
   - **Autonomous diagnosis and treatment recommendations are explicitly out of scope.** Excluding them does not by itself settle regulatory status under US (FDA CDS) or EU (EU AI Act / MDR) rules; each AI feature must undergo a documented US and EU regulatory and medical-device classification based on its intended use and the role of human review before it is built or released.
6. **Strictly optional:**
   - Every core clinic and patient workflow must work cleanly, quickly, and completely with AI disabled. AI accelerates good workflows; it never compensates for weak core UX or locks out clinics without local inference hardware.

---

## High-Value Agent Workflows by Audience

### 1. Clinicians
- **Cited longitudinal chart synthesis:** On-demand pre-visit summary across local and patient-consented records (highlighting recent changes, trends, active problems, medications, and abnormal results) with clickable citations back to each accessible source record (and an explicit unavailable-source marker, without leaking content, if a source is later revoked, sealed, or deleted).
- **Visit documentation & ambient drafting:** Turning clinician shorthand, rooming inputs, or optional encounter transcripts into structured SOAP note drafts and proposed structured updates (problems, medications, allergies) ready for review and sign-off.
- **Coding & terminology assistance:** Suggesting structured clinical codes (LOINC, SNOMED CT, ICD-10/11) and sensitivity labels from clinical text so coded entry stays fast.
- **Result & in-basket summarization:** Drafting concise plain-language patient explanations for reviewed results or summarizing long multi-message threads.

### 2. Clinic Staff (Front Desk, MA / Nurse, Biller)
- **Document & fax extraction (P1):** Reading inbound PDFs, consult letters, and scanned lab reports to propose patient match, document category, and structured draft entries for clinician review.
- **Intake & rooming preparation:** Highlighting overdue reconciliations, missing allergies, or open outside-record discovery categories before the clinician enters the room.
- **In-basket triage & routing:** Suggesting urgency, owner/pool routing, and draft administrative replies for staff approval.
- **Coding-query drafting (when RCM is enabled):** Flagging missing encounter coding details and drafting clear clarification queries for the clinician’s in-basket without modifying clinical records.

### 3. Patients (Patient App)
- **Plain-language explanations:** Explaining diagnoses, lab results, medication instructions, and visit summaries in accessible everyday language—privately on the patient’s own terms.
- **Cross-border & cross-language clarity:** Translating medical records or visit summaries for a patient traveling or living abroad without sending their longitudinal wallet to external servers.
- **Visit preparation & consent understanding:** Helping patients prepare questions for an upcoming appointment or understand what categories a clinic’s access request is asking for before approving or narrowing a grant.

---

## Out of Scope / Explicit Non-Goals

- Sending protected health information to remote, third-party cloud LLM providers.
- Autonomous clinical diagnosis, clinical risk scoring, or treatment/prescribing recommendations.
- Autonomous sign-off, automatic order/prescription submission, or unreviewed mutation of clinical records.
- Silent background profiling or indexing of patient-shared records outside explicit consent and invocation.
- Requiring AI or specialized GPU hardware to deploy or operate a Glanis clinic node.
