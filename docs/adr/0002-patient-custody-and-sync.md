---
id: ADR-0002
title: Dual Custody — Node-Authoritative Records, Patient-Held Replica
status: current
date: 2026-11-28
deciders: []
supersedes: null
superseded_by: null
tags: [custody, sync, data-model, provenance, audit, patient-app]
---

# ADR-0002: Dual Custody — Node-Authoritative Records, Patient-Held Replica

## Context

[vision.md](../vision.md) principle 4 requires **dual custody**:

- provider nodes hold their patients' clinical records (institutional autonomy, data residency, medico-legal retention);
- the patient holds their **own longitudinal copy on their device**, available and portable across providers and borders;
- only authorized clinician accounts can author clinical records, and shared records are **verified** at share time.

The use case "patient can view their health data" can be built in two very different ways: the app reads live from the node, or the app holds a synced copy. Only the synced copy meets the vision. A patient who moves country or loses contact with a clinic must still have their history, and that history covers several providers, which no single node holds.

Later phases add reconciliation across sources and node-to-node exchange. Records also travel between organizations through the patient's device ([ADR-0003](./0003-consent-discovery-and-grants.md) §6). So the data model has to support verification from the start. A signature can't be added after the fact.

## Decision

### 1. Who is authoritative for what

| Data | Authoritative copy | Replicas |
| ---- | ------------------ | -------- |
| Clinical record authored by organization O | O's node | Patient device, and organizations it is shared with (as a *received* record) |
| Consent grants, revocations, discovery settings | Patient device (signed by the patient) | Mirrored to the organizations they concern, so those organizations can enforce them |
| Patient restrictions on a record | Patient device (signed by the patient) | Mirrored **only** to organizations that already hold that record. Organizations that don't hold it never learn it exists. Before a record's first delivery, the patient app enforces the restriction itself. On first delivery, the record's current restrictions are sent with it |
| Audit events | The node where the access happened | Access events about a patient are pushed to that patient's device |

The patient device holds a **replica of clinical records but can never edit them**. Patients can't change or delete clinical records (principle 4, authorship). They can add two kinds of patient-authored data. Both are kept separate from clinical content and never change its hash or signature:

- **Annotations:** notes the patient adds to a record.
- **Restrictions:** extra sensitivity labels, or a per-record `patient-restricted` exclusion ([ADR-0004](./0004-category-taxonomy.md) §4).
  - **Signing:** each copy of a restriction is signed with the patient key for the organization that receives it: K_A for organization A, K_B for organization B.
  - **Lifting:** the patient can lift a restriction with a signed **restriction lift** that refers to it. A lift is sent to the same organizations as the restriction.
  - **What a lift does not do:** a lift never re-delivers a record that was deleted or sealed. The record is simply re-evaluated against active grants.

### 2. Records: immutable, versioned, signed

- **Two IDs per record:** a **record ID** names the logical record, globally unique and not specific to one node. A **version ID** names each version of it. Versions are never updated in place. A correction creates a new version that points to the previous one.
- **Statuses are derived, never written into a signed version:**
  - `amended` is derived either from a newer signed version that points to this one or from a supersession assertion. The authoring organization also signs a **supersession assertion** for the old version. It names only the old version and reveals none of the new content, so organizations that may not receive the new version still learn the old one is out of date.
  - `entered-in-error` and `retracted-wrong-patient` are **separate status assertions**, signed by the organization. `entered-in-error` refers to a version ID. `retracted-wrong-patient` refers to the **record ID**.
  - The default clinical and patient views show only the current, valid version. Superseded content stays in a clearly marked history.
- **At a receiving organization:** a superseded version stays in the marked history as long as an active grant still covers that version under [ADR-0003](./0003-consent-discovery-and-grants.md) §5 rules 1–4. Rule 5 applies only to delivery. The supersession assertion is enough to show the version as out of date, whether or not the newer version was delivered. An `entered-in-error` version is replaced by a "withdrawn" marker with no content. The marker is shown to care-team members who had accessed that version.
- **Wrong-patient corrections:** a `retracted-wrong-patient` assertion applies to **every version** of the record. It purges them from the wrong patient's device and from every organization that holds them, whatever the state of the grant. Each holder keeps a minimal **retraction marker**, keyed by record ID, so a delivery that arrives late can't bring the content back. The authoring node keeps its internal audit trail of the error.
- **Drafts:** a record is mutable while it is a **draft**. It becomes immutable and enters the patient's feed only when the clinician **signs it off**.
- **Provenance from day one:** every version carries:
  - record ID and version ID, plus a link to the previous version;
  - the originating node and organization;
  - the **subject**: the authoring organization's pseudonymous identifier for the patient (§6);
  - the author (clinician account and role);
  - authored-at and signed-off-at timestamps;
  - its category and clinician-set sensitivity labels ([ADR-0004](./0004-category-taxonomy.md));
  - a content hash over a fixed canonical serialization;
  - a **signature** from the originating organization's key, with its key ID.
- **Label changes:** a clinician can add a sensitivity label later without amending the clinical content, by issuing a separate signed label assertion that refers to the version.
- **What signatures make possible:** any receiver can verify a record that reached it through a patient device. Signatures, IDs, versions and hashes also make reconciliation possible later. Foundation implements signing and verification. How keys are distributed and trusted across organizations is left to a follow-up ADR.

### 3. Sync: per-patient change feed, node → device

- **Feed contents:** each organization keeps an **append-only change feed** per linked patient, containing:
  - signed-off record versions;
  - label assertions and status assertions, including retractions;
  - incoming **access requests**;
  - acknowledgements of consent changes;
  - **access audit events**;
  - the current **audit chain head** (§5).
- **Pulling:** the patient app pulls each feed incrementally with a cursor. Sync is idempotent: applying a version the device already has does nothing.
- **Push notifications:** these are opaque wake-up pings that carry **no health information or category metadata**. They go through third-party gateways (APNs, FCM).
- **Several organizations:** a patient app can be linked to several organizations, with one cursor each. The local store is the union of all of them, keyed by record ID and version ID.
- **Consent changes:** changes made on the device are signed by the patient and sent to the organization concerned. The patient app stops sharing as soon as the revocation is signed locally. The receiving node enforces it once it has durably applied it. Until then the UI shows it as "pending". Expiry is time-based and needs no acknowledgement ([ADR-0003](./0003-consent-discovery-and-grants.md) §5).

### 4. On-device storage

- The local store is encrypted at rest, with a key protected by the platform keystore.
- The app works fully offline for viewing records and for deciding on requests already on the device. Those decisions sync when the device is back online.

### 5. Audit trail is part of the core

- **What is logged:** each node keeps one **append-only, hash-chained audit log per organization** it hosts. It does not keep a single log for the whole node, so organizations on the same node can't see each other's activity, and the log follows the consent boundary in [ADR-0003](./0003-consent-discovery-and-grants.md) §1. Each log records:
  - data-access events (who, which records or scope, under which grant or role);
  - denied accesses;
  - consent lifecycle events;
  - medico-legal accesses;
  - sync pulls by patient devices.

  Individual grant evaluations are not logged one by one.
- **What the patient sees:** access events about a patient go into that patient's feed. Sync pulls stay on the node for security forensics.
- **Witnessing:** each feed batch carries a **checkpoint signed by the organization**: the sequence number, chain-head hash and timestamp. The patient's device keeps these checkpoints as evidence. If the operator rewrites the log, an auditor with access to the full log can detect it by comparing against the checkpoints. The device can't detect a rewrite by itself, and no checkpoint can reveal an access the node never logged. Consistency proofs the patient's app can check directly are a follow-up.
- **Break-glass:** break-glass access (principle 5) will add its justification to this same mechanism, so it won't need a separate log.

### 6. Patient identifiers are per organization

There is **no global patient identifier**:

- **Pseudonymous subject per organization:** each organization gives the patient a pseudonymous **subject** identifier when it registers them. This can happen before the patient links their app, so records written earlier already carry the subject.
- **Link statement:** when the patient links, the app creates a **patient key specific to that organization**. Keys are never reused across organizations, so a key can't become a global identifier. The organization signs a link statement: "subject X at organization O is bound to key K_O".
- **Mapping:** the patient app keeps the mapping between subjects and keys for all its organizations.
- **Binding when sharing:** when the app delivers organization A's record to organization B, it sends three things together:
  - the record, signed by A, with subject X;
  - A's link statement binding X to K_A;
  - a **delivery binding**, signed with both K_A and K_B, stating that X at A and the patient's identity at B are the same person.

  B verifies the whole chain, and checks that the grant is signed with K_B. B learns that A has a pseudonym for this patient only because the patient consented to the share. Unless the patient consents, two organizations can't match a patient.

This ADR fixes the requirement. The proof format and its cryptography belong to the identity and linking ADR.

## Alternatives Considered

- **Thin patient client (live reads from the node, no local copy):** simplest, but it contradicts principle 4. The patient's history would stay fragmented across institutions and be unavailable offline or abroad.
- **Patient device as the only source of truth (nodes hold only what is shared with them):** maximizes patient sovereignty, but breaks medico-legal retention for providers and makes losing the device catastrophic.
- **Peer-to-peer CRDT sync of a mutable record:** handles concurrent edits, but clinical records shouldn't be concurrently editable. Immutable signed versions plus a feed are simpler and easier to audit.
- **Content hash without signatures:** cheaper, but anyone holding a record, including a modified patient app, can alter or forge it and recompute the hash. That fails the authorship and verification requirement for patient-mediated sharing.
- **Global patient identifier:** simplifies matching, but lets organizations correlate a patient without consent and recreates a central identity point.

## Consequences

### Positive
- The patient's copy covers every linked organization and doesn't depend on any one clinic staying reachable.
- Signatures, immutability and provenance make authorship checkable, verification at share time possible, and later reconciliation tractable.
- The audit trail exists before break-glass does. Patients keep signed checkpoints of it as evidence.

### Trade-offs & Risks
- **Device loss.** Grants and restrictions that were already acknowledged survive on the organizations' nodes, and each organization can resend its own records. Changes still pending, patient annotations, and records from organizations that no longer exist are lost unless there is a backup the patient controls. This ADR doesn't solve it.
- **Patient identity on a new device.** Re-linking a new device needs strong identity proofing and an account recovery flow. Weak recovery is the system's biggest account-takeover risk.
- **Offline revocation window.** A revocation made while offline leaves a window in which the patient believes access has stopped and it hasn't yet. The UI must make this explicit.
- **Key management.** Organizations need signing keys from day one. Key rotation and compromise handling must be designed before production.
- **Storage growth.** Device storage grows over a lifetime. Large binaries such as imaging need fetching on demand instead of full replication.

## Follow-ups

- ADR: patient identity, linking and device recovery. This is a **prerequisite** for building use cases 3 and 4.
- ADR: organization signing keys, including distribution, rotation and trust.
- ADR: a policy for when and how records are released to the patient (for example, results before the clinician has reviewed them).
- ADR: an encrypted backup controlled by the patient.
- ADR: a strategy for large attachments (imaging, documents).
- ADR: reconciliation and verification at share time, after the first end-to-end flow.
