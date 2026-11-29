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

Two of the four structuring use cases depend directly on this model: *clinician requests access to a health data category* and *patient authorizes access*. A third, *clinician views shared data*, completes the loop. Principle 4 also keeps provider nodes as legitimate custodians of the records they author, so the consent model has to say exactly which data it governs.

## Decision

### 1. Scope: what consent governs

- **Records a node authored itself** are governed by that node's institutional access control (roles, care team) and are always audited ([ADR-0002](./0002-patient-custody-and-sync.md)). This is the node's own medico-legal record, and patient consent does not gate it in Foundation.
- **Everything else** — records the node did not author, which come from the patient's longitudinal copy or, later, from other nodes — is **default-deny** and readable only through a patient-issued **grant**.

### 2. Care relationship (prerequisite for discovery)

A node can only discover or request data for a patient after the patient has **linked** to that node (e.g. by scanning a code at the clinic or accepting an invitation in the app). Unlinked nodes can't see that a patient exists in Glanis. Linking is itself an audited, patient-initiated act.

### 3. Discovery manifest

- After linking, the patient app publishes a **discovery manifest** to the node: the list of categories ([ADR-0004](./0004-category-taxonomy.md)) for which the patient holds records, with no content, counts or dates.
- **Sensitive categories are excluded from the manifest by default.** The patient can include them, and can exclude any other category. A hidden category isn't marked as hidden: the clinician just doesn't see it.
- The manifest is built and sent by the patient app, because only the app holds the full multi-node record. The patient can update or withdraw it at any time.

### 4. Access request

A request names: requesting node, requesting clinician, categories, **purpose** (free text plus a coded reason), and the **duration** requested. A clinician can only request categories that appear in the manifest, or make an open "anything relevant to <purpose>" request that the patient answers by choosing categories.

### 5. Grant

The patient can **approve, partially approve** (a subset of categories, or a shorter duration) or **decline**. An approval creates a grant:

```
Grant {
  id, patientId,
  grantee: { nodeId, clinicianId? },  // the node's care team, optionally limited to one clinician
  categories: CategoryId[],
  includeSensitive: SensitivityLabel[],  // sensitive records within a category need an explicit opt-in
  purpose, issuedAt, expiresAt,          // expiry is mandatory; no open-ended grants in Foundation
  revokedAt?, sourceRequestId?
}
```

- The patient can also issue grants **proactively**, without a request (e.g. "share my allergies with this clinic").
- **Evaluation:** a record is readable through grant G if the grant isn't revoked or expired, the record's category is in `G.categories`, and every sensitivity label on the record is in `G.includeSensitive`. This is a pure function in `packages/domain` ([ADR-0001](./0001-monorepo-layout.md)).

### 6. Delivery of granted data

When a grant takes effect, the **patient app pushes the matching records** to the node from its local copy (patient-mediated sharing). Native node-to-node exchange under a grant comes later and will reuse the same grant object. Records the node receives keep their original provenance and are stored as **received records**, separate from records the node authored.

### 7. Revocation and expiry

- Revocation or expiry stops **future** access and sharing straight away, once the node acknowledges it.
- Records the node already received **are retained** as part of its medico-legal record of the care it gave, but they are frozen: no further updates flow in, and every later access is still audited and visible to the patient.
- The patient is told this at the moment of granting ("what you share may be retained by the clinic as part of your care record"), so their consent is informed and not illusory.

### 8. Transparency

Every request, decision, grant, revocation and access to received records produces an audit event that appears in the patient's app.

## Alternatives Considered

- **Grant to individual clinicians only:** maximum precision, but care is delivered by teams (nurses, on-call doctors), and per-person grants would produce constant re-requests. The default grantee is the node's care team, with an optional clinician restriction.
- **Consent gating a node's own authored records too:** purest patient sovereignty, but in conflict with medico-legal retention and with a clinician's ability to read their own notes. Can be revisited for specific jurisdictions through a later ADR.
- **Delete received data on revocation:** matches a strong reading of "for how long", but clashes with legal retention duties in most jurisdictions and can't be guaranteed anyway (the clinician has already seen it). We chose honest retention with disclosure over a promise we can't keep.
- **Node-computed discovery (node indexes all of a patient's categories):** would require nodes to know about records held elsewhere, which leaks information. Making the manifest patient-published keeps discovery under patient control.

## Consequences

### Positive
- The consent rule fits on one line and is tested once in the shared domain package.
- Sensitive data has two layers of protection: hidden from discovery, and requiring an explicit opt-in within a grant.
- Grants are reusable for node-to-node exchange and break-glass auditing later.

### Trade-offs & Risks
- Patient-mediated delivery means granted data only flows while the patient's device is online. That's acceptable for planned care, not for emergencies (break-glass is out of scope here).
- Retaining received data after revocation is a real limit on patient control. It must be stated plainly in the product, not buried in terms.
- Discovery shows that a category exists. Even with sensitive categories hidden by default, a patient may not realize what a visible category reveals. The manifest UI needs careful design.
- Some jurisdictions may require consent even for intra-node access. The scope rule in §1 may need jurisdiction-specific overrides (a future localization adapter concern).

## Follow-ups

- ADR: break-glass access — who can invoke it, required justification, how it shows up in the audit trail and how the patient is notified afterwards.
- ADR: patient linking flow and identity proofing (shared with ADR-0002's follow-up).
- UX spec: request and approval screens, including the retention disclosure.
