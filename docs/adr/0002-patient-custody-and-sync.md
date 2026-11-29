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
- only authorized clinician accounts can author clinical records.

The use case "patient can view their health data" can be built in two very different ways: the app reads live from the node, or the app holds a synced copy. Only the second meets the vision. A patient who moves country or loses contact with a clinic must still have their history, and that history must cover several providers, which no single node holds.

Later phases add reconciliation across sources and cross-node exchange. The data model has to support them from the start, even though Foundation runs with one node.

## Decision

### 1. Who is authoritative for what

| Data | Authoritative copy | Replicas |
| ---- | ------------------ | -------- |
| Clinical record authored at node N | Node N | Patient device, and any node it is later shared with (as a *received* record) |
| Consent grants, discovery settings, patient preferences | Patient device | Mirrored to the nodes they concern, so the node can enforce them |
| Audit events | The node where the access happened | Access events about a patient are pushed to that patient's device |

The patient device is a **replica of clinical records, never an editor of them**. Patients cannot edit or delete clinical records (principle 4, authorship). They can annotate them, but annotations are a separate, clearly patient-authored record type that is never mixed into clinical content.

### 2. Records are immutable and versioned

- A clinical record is never updated in place. A correction is a new version that references the previous one, and the previous version stays readable with its status (`amended`, `entered-in-error`).
- Every record carries **provenance** from day one: record ID (globally unique, not node-local), originating node ID, author (clinician account ID and role), authored-at and recorded-at timestamps, category (see [ADR-0004](./0004-category-taxonomy.md)), and a content hash.
- This is what makes share-time **reconciliation and verification** possible later: records can be deduplicated by ID, ordered by version and checked against their hash and origin. Foundation does not implement reconciliation, but must not produce records that can't be reconciled.

### 3. Sync: per-patient change feed, node → device

- Each node keeps an **append-only change feed per patient**: new record versions, plus mirrored-consent acknowledgements.
- The patient app pulls the feed incrementally with a cursor, and gets push notifications when there is something new. Sync is idempotent: re-applying a version the device already has is a no-op.
- A patient app can be linked to **several nodes** and keeps a cursor for each one. The local store is the union of all linked nodes' records, keyed by global record ID.
- In the other direction, consent changes made on the device are sent to the affected node and only count as in effect once the node acknowledges them. The UI shows "pending" until then.

### 4. On-device storage

- The local store is encrypted at rest with a key protected by the platform keystore.
- The app works fully offline for viewing and for deciding on requests that are already on the device. Decisions sync when the device is back online.

### 5. Audit trail is part of the core

- Every read of clinical data by anyone other than the patient, every consent decision and every grant evaluation is written to an **append-only, tamper-evident audit log** at the node (hash-chained entries).
- Access events about a patient are added to that patient's change feed, so the patient can see who accessed what and when. Break-glass access (principle 5) will add its justification field to this same mechanism and does not need a separate log.

## Alternatives Considered

- **Thin patient client (live reads from the node, no local copy):** simplest to build, but contradicts principle 4. The patient's history would still be fragmented across institutions, and unavailable when offline or abroad.
- **Patient device as the single source of truth (nodes hold only what is shared with them):** maximizes patient sovereignty, but breaks medico-legal retention for providers and makes a lost device catastrophic.
- **Peer-to-peer CRDT sync of a mutable record:** handles concurrent edits, but clinical records should not be concurrently editable. Immutable versioned records plus a feed are simpler and easier to audit.

## Consequences

### Positive
- The patient's copy covers every linked node and does not depend on any single clinic staying reachable.
- Immutability, provenance and hashes make audit, reconciliation and later verification tractable.
- The audit trail exists before break-glass does, so adding break-glass is incremental.

### Trade-offs & Risks
- **Device loss.** A node can rebuild its own records on a new device, but grants that only lived on the lost device, patient annotations and records from nodes that no longer exist are lost unless there is a patient-controlled backup. Not solved here.
- **Patient identity on a new device.** Re-linking a new device to existing nodes needs a strong identity-proofing and account recovery flow. Weak recovery here is the system's biggest account-takeover risk.
- Pending consent changes made offline create a window where the patient believes a revocation is in effect and it is not yet. The UI must make this explicit.
- Storage on the device grows over a lifetime. Large binaries (imaging) need lazy fetching instead of full replication.

## Follow-ups

- ADR: patient identity, node linking and device recovery.
- ADR: encrypted patient-controlled backup.
- ADR: strategy for large attachments (imaging, documents).
- ADR: reconciliation and verification at share time (Foundation phase, after the first end-to-end flow).
