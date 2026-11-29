---
id: ADR-0003
title: Consent Model — Discovery, Requests and Grants
status: current
date: 2026-11-28
deciders: []
supersedes: null
superseded_by: null
tags: [consent, privacy, authorization, discovery]
---

# ADR-0003: Consent Model — Discovery, Requests and Grants

## Context

[vision.md](../vision.md) principle 1 makes the patient the sovereign hub of their record: they control **who** can access **what**, and **for how long**. It also introduces **consent-driven discovery**: a new provider can see which categories of information exist without seeing their content, and can request specific categories, which the patient approves or declines from their app.

This ADR covers the Foundation use cases *clinician requests access to a health data category* and *patient authorizes access* (see the [use-case list](./README.md#foundation-use-cases)), plus the step that completes them: the clinician reads what was shared. Principle 4 keeps providers as legitimate custodians of the records they author, so the consent model has to say exactly which data it governs.

## Decision

### 1. Scope: the consent boundary is the authoring organization

- An **organization** (a clinic, a hospital service, a practice) is a first-class type in `packages/domain`. It has a defined **care team**: the clinician accounts that belong to it. A node hosts one or more organizations.
- **Records an organization authored itself** are readable by its own care team under institutional access control, and are always audited ([ADR-0002](./0002-patient-custody-and-sync.md) §5). This is its own medico-legal record, and patient consent doesn't gate it in Foundation.
- **Everything else** is **default-deny**, including records authored by another organization on the same node. It is readable only through a patient-issued **grant**.
- Because the boundary is the organization, not the node, a large multi-organization node cannot become one consent-free pool. It also means the Foundation demo can exercise consent with two organizations (see §9).

### 2. Care relationship (prerequisite for discovery)

An organization can only discover, request or receive data for a patient after the patient has **linked** to it, for example by scanning a code at the clinic or accepting an invitation in the app. Organizations the patient hasn't linked to cannot tell whether that patient exists in Glanis. Linking is a patient-initiated act, and it is audited. Each link uses a **per-organization pseudonymous patient identifier** ([ADR-0002](./0002-patient-custody-and-sync.md) §6).

### 3. Discovery manifest

- After linking, the patient app publishes a **discovery manifest** to the organization. The manifest lists the categories ([ADR-0004](./0004-category-taxonomy.md)) for which the patient holds records **authored elsewhere**, with no content, counts or dates.
- Categories and records that are sensitive, or that the patient has restricted, are **left out by default**. The patient can include them, and can leave out any other category. A hidden category isn't flagged as hidden. The clinician simply doesn't see it.
- The patient app builds and sends the manifest, because only the app holds the full record across organizations. The patient can update or withdraw it at any time.

### 4. Access request

- A request names:
  - the requesting organization and clinician;
  - the categories;
  - optionally, **sensitivity scopes** that are clinically relevant (for example, `mental-health` for a medication review). A request names these without knowing whether any such records exist;
  - a **purpose**, as free text plus a coded reason;
  - the **duration** requested.
- The clinician can request categories that appear in the manifest. Alternatively, they can make an open request ("anything relevant to <purpose>") and the patient answers it by choosing categories.
- Requests reach the patient through their change feed ([ADR-0002](./0002-patient-custody-and-sync.md) §3).

### 5. Grant

The patient can **approve**, **partially approve** (fewer categories, fewer sensitivity scopes, or a shorter duration) or **decline**. An approval creates a **grant, signed by the patient**:

```
Grant {
  id, patientRef,                         // the per-organization pseudonymous ID of the grantee organization
  grantee: { organizationId, clinicianId? },  // the care team, or narrowed to one clinician
  categories: CategoryId[], taxonomyVersion,
  includeSensitive: SensitivityLabel[],   // sensitive records need an explicit opt-in
  purpose, issuedAt, expiresAt,           // expiry is mandatory; no open-ended grants in Foundation
  revokedAt?, sourceRequestId?, patientSignature
}
```

- **Proactive grants:** the patient can also issue a grant without a request, for example "share my allergies with this clinic".
- **Showing who is approved:** the approval screen names the audience: either the organization's care team or the single named clinician.
- **Warning about withheld records:** when a granted category contains sensitive or restricted records that won't be included, the approval screen says so. This matters most for `medications` and `allergies`, where a missing record is a safety risk. The clinician's view always states that shared data reflects what the patient consented to and may be incomplete. It never reveals whether anything was held back.
- **Ongoing sharing:** a grant is a **subscription for its lifetime**. While it is active, the patient app pushes matching records that already exist and any new ones that arrive later.

**Evaluation.** This is a pure function in `packages/domain` ([ADR-0001](./0001-monorepo-layout.md)), enforced by the receiving organization's node. A reader may read a received record through grant G when all of the following hold:

1. G's patient signature is valid, and G refers to the same patient as the record.
2. The reader is an authenticated member of `G.grantee.organizationId`'s care team. If `G.grantee.clinicianId` is set, the reader must be that clinician.
3. The current time is before `G.expiresAt`, and G has not been revoked. Expiry is time-based and needs no acknowledgement.
4. The record's category is in `G.categories`.
5. Every sensitivity label and patient restriction on the record is covered by `G.includeSensitive`. A per-record `patient-restricted` exclusion is never covered.
6. The record version is current. Superseded versions and `entered-in-error` versions are never delivered under a grant.

### 6. Delivery of granted data

- **Patient-mediated sharing:** the **patient app pushes matching records** to the organization from its local copy. Native node-to-node exchange under a grant comes later and will reuse the same grant object.
- **Check on ingest:** the receiving node **verifies each record's signature and re-runs the grant check** when records arrive ([ADR-0002](./0002-patient-custody-and-sync.md) §2). It rejects anything outside the grant, so it doesn't rely on the app having filtered correctly.
- **Received records:** accepted records keep their original provenance. They are stored as received records, separate from records the organization authored.
- **Two states for the clinician:** the clinician UI tells apart "grant active" and "records delivered", because a delivery can be delayed when the patient's device is offline.

### 7. Revocation, expiry and retention

When a grant expires or the patient revokes it, ordinary clinical reads through that grant stop. Expiry takes effect when its time is reached. Revocation takes effect when the receiving node durably applies the patient-signed revocation. What happens to the records already received depends on whether anyone used them:

- **Records never accessed under the grant** are deleted from the receiving node.
- **Records that were accessed** are **sealed**:
  - they are hidden from all clinical views;
  - they can be read only through an explicit **medico-legal access**, such as defending a complaint or reviewing the care given. A medico-legal access requires a stated justification, is audited, and notifies the patient. It uses the same mechanism that break-glass access will use;
  - they are kept for a retention period set by organization or jurisdiction policy. Glanis does not set this period globally.
- **Informed consent:** the patient is told at the moment of granting that records a clinic has used may be kept, sealed, for that clinic's legal retention period. Their consent is then informed, not illusory.

### 8. Transparency

Every request, decision, grant, revocation, delivery, access to received records and medico-legal access produces an audit event. Each of these events appears in the patient's app.

### 9. Foundation demonstration

The first end-to-end slice must run with **at least two organizations**. They can share one node or run on two nodes. The flow:

1. Organization A captures and signs off a record.
2. The patient's app syncs it.
3. Organization B links to the patient and sees the manifest.
4. Organization B requests a category.
5. The patient approves the request.
6. The app delivers the records to B, and a clinician at B reads them.
7. The patient revokes the grant, and the records move to the sealed state.

## Alternatives Considered

- **Node as the consent boundary:** simpler, but it turns a hospital-group or regional node into one large, consent-free institutional record, which is exactly what principle 1 rejects. It would also leave a single-node Foundation with nothing to consent to.
- **Grant to individual clinicians only:** maximum precision, but care is delivered by teams (nurses, on-call doctors), and per-person grants would produce constant re-requests. The care team is the default grantee, and a grant can optionally be narrowed to one clinician.
- **Consent gating an organization's own authored records too:** the purest form of patient sovereignty, but it conflicts with medico-legal retention and with a clinician's ability to read their own notes. A later ADR can revisit this for specific jurisdictions.
- **Keep received data fully readable after revocation:** honest about retention, but it empties "for how long" of meaning and makes mandatory expiry cosmetic. We rejected it in favor of deleting unused records and sealing used ones.
- **Delete all received data on revocation:** the strongest reading of "for how long", but it clashes with legal retention duties for data that informed care. We rejected it for records that were actually accessed.
- **Node-computed discovery (the node indexes every category a patient has):** nodes would need to know about records held elsewhere, which leaks information. A patient-published manifest keeps discovery under patient control.

## Consequences

### Positive
- Consent is a single, signed, testable rule in the shared domain package, enforced again when records are ingested.
- Sensitive data has three layers of protection: it is hidden from discovery, it needs an explicit opt-in within a grant, and the patient can restrict individual records.
- Revocation has real effect on access, and retention is limited to data that was actually used.
- The Foundation slice exercises all four use cases.

### Trade-offs & Risks
- Patient-mediated delivery means granted data only flows while the patient's device is online. This is acceptable for planned care but not for emergencies. Break-glass is a separate ADR.
- Discovery reveals that a category exists. Even with sensitive categories hidden by default, a patient may not realize what a visible category reveals. The manifest UI needs careful design.
- Records missing from a partial grant can mislead a clinician. Showing the scope (§5) reduces this risk but doesn't remove it.
- Some jurisdictions may require consent even for access within an organization, so the rule in §1 may need overrides per jurisdiction. That is a future localization concern.
- Sealing depends on the node behaving honestly. Witnessing the audit log ([ADR-0002](./0002-patient-custody-and-sync.md) §5) makes misuse detectable, but can't prevent it.

## Follow-ups

- ADR: break-glass access, using the same audited-access mechanism as medico-legal access to sealed records.
- ADR: patient identity, linking and device recovery (prerequisite for building use cases 3 and 4).
- UX spec: request and approval screens, including the audience, withheld-record warnings and the retention disclosure.
