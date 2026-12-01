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

- After linking, the patient app publishes a **discovery manifest** to the organization, signed with the patient's key for that organization. The manifest lists the categories ([ADR-0004](./0004-category-taxonomy.md)) for which the patient holds records **authored elsewhere**, with no content, counts or dates.
- Categories hidden by default, and records with a label or a patient restriction ([ADR-0004](./0004-category-taxonomy.md) §4), are **left out by default**. The patient can include them, and can leave out any other category. A hidden category isn't flagged as hidden. The clinician simply doesn't see it.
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

The patient can **approve**, **partially approve** (fewer categories, fewer sensitivity scopes, or a shorter duration) or **decline**. A decline is a small object signed by the patient that refers to the request, and it carries no reason. An approval creates a **grant, signed by the patient**:

```
Grant {                                    // immutable once signed
  id, patientRef,                          // the patient's pseudonymous ID at the grantee organization
  grantee: { organizationId, clinicianId? },  // the care team, or narrowed to one clinician
  categories: CategoryId[], taxonomyVersion,
  includeSensitive: SensitivityLabel[],    // sensitive records need an explicit opt-in
  purpose, issuedAt, expiresAt,            // expiry is mandatory; no open-ended grants in Foundation
  replaces?: GrantId,                      // renewal or change; carries over records already delivered
  sourceRequestId?, patientSignature       // signed with K_B, the patient's key for the grantee (ADR-0002 §6)
}

Revocation { grantId, patientRef, issuedAt, patientSignature }   // a separate object, also signed with K_B
```

- **Proactive grants:** the patient can also issue a grant without a request, for example "share my allergies with this clinic".
- **Showing who is approved:** the approval screen names the audience: either the organization's care team or the single named clinician.
- **Warning about withheld records:** when a granted category contains sensitive or restricted records that won't be included, the approval screen says so. This matters most for `medications` and `allergies`, where a missing record is a safety risk. The clinician's view always states that shared data reflects what the patient consented to and may be incomplete. It never reveals whether anything was held back.
- **Ongoing sharing:** a grant is a **subscription for its lifetime**. While it is active, the patient app pushes matching records that already exist and any new ones that arrive later.
- **`encounters` is never pre-selected.** Free-text notes enter `G.categories` only when the patient selects `encounters` themselves, including when answering an open request ([ADR-0004](./0004-category-taxonomy.md) §4).

**Evaluation.** The evaluation is made of two pure functions in `packages/domain` ([ADR-0001](./0001-monorepo-layout.md)).

`grantCovers(G, record, ctx, mode)` holds when all of the following are true.

- `mode` is either `delivery` or `held`.
- `ctx` is the evaluation context. It contains:
  - the organization public keys;
  - the link statements and delivery binding for the record;
  - revocations and replacements;
  - labels and restrictions;
  - the supersession, status and retraction assertions the evaluator holds;
  - the current time.

`grantCovers` doesn't need the care team. Only `canRead` does. The patient app uses it to filter what it sends, and the receiving node uses it when records arrive and when they are read.

1. **Signatures and patient match.** G's signature is valid. The record's signature and subject chain back to `G.patientRef` through the link statement and delivery binding ([ADR-0002](./0002-patient-custody-and-sync.md) §6).
2. **Still active.** All three of these hold:
   - the current time is before `G.expiresAt`;
   - no valid `Revocation` of G has been applied;
   - no valid grant with `replaces: G.id` has been applied. A replacement must be for the same `patientRef` and the same grantee organization. It may change the clinician audience.

   On the node, "applied" means durably applied. On the patient app, a revocation or replacement counts from the moment it is signed locally. Expiry depends only on time and needs no acknowledgement.
3. **Category.** The record's category is in `G.categories`.
4. **Sensitivity.** Every clinician label and patient restriction on the record is covered by `G.includeSensitive`. A per-record `patient-restricted` exclusion is never covered.
5. **Valid version (in `delivery` mode).** The version is current and valid as of the latest verified state the **evaluator** holds. For the app, that is its local copy. For the node on ingest, that includes its retraction markers and the supersession assertions it holds. Superseded, `entered-in-error` and retracted versions are never delivered. Versions already held follow [ADR-0002](./0002-patient-custody-and-sync.md) §2.

`canRead(reader, G, …)` adds one rule: the reader must be an authenticated member of `G.grantee.organizationId`'s care team, and must be the named clinician if `G.grantee.clinicianId` is set.

### 6. Delivery of granted data

- **Patient-mediated sharing:** the **patient app pushes matching records** to the organization from its local copy. Native node-to-node exchange under a grant comes later and will reuse the same grant object.
- **First delivery:** a record arrives together with its clinician label assertions and its current patient restrictions. The receiving node **verifies each record's signature chain** ([ADR-0002](./0002-patient-custody-and-sync.md) §2, §6). It verifies the attached assertions and **re-runs `grantCovers`** with them. It rejects records outside the grant, so it doesn't rely on the app having filtered correctly. It stores only the records that pass, atomically with their labels and restrictions. This also applies to amendments.
- **New versions (amendments):** these carry new clinical content. They are delivered only while an active grant covers the new version.
- **Updates that carry no content:** these are forwarded **whenever the organization still holds the version, whether or not a grant is active, sealed copies included**:
  - supersession assertions;
  - entered-in-error and retracted-wrong-patient assertions;
  - clinician label assertions;
  - patient restrictions.

  A `retracted-wrong-patient` assertion goes to any organization that holds **any** version of the record.

  The node accepts these updates after verifying their signatures, **even when they remove access**, and then re-evaluates the stored copy. A record that no active grant covers any more is handled under §7.
- **Received records:** accepted records keep their original provenance. They are stored as received records, separate from records the organization authored.
- **Two states for the clinician:** the clinician UI tells apart "grant active" and "records delivered", and shows when the records were last synced. Delivery and updates both depend on the patient's device being online, so they can be delayed.

### 7. Revocation, expiry and retention

When a grant expires or the patient revokes it, ordinary clinical reads through that grant stop. Expiry takes effect when its time is reached. The node processes it **at that time**, rather than the next time someone reads the record. The resulting seal or delete events go into the patient's feed straight away, so the patient app always knows which organizations still hold which versions. Revocation takes effect when the receiving node durably applies the patient-signed `Revocation`.

The rules below apply to a received record version once **no active grant at the organization covers it**. That can happen through expiry, revocation, a late clinician label or a patient restriction. While any other active grant still covers the version, nothing happens to it.

**Replacement:** applying a grant G′ with `replaces: G` ends G and carries over the records already delivered under it, in one atomic step. Carried-over versions must still satisfy `grantCovers(G′)`. Those that no active grant covers any more are handled under the rules below. A replacement can therefore narrow access, and versions G′ still covers are not deleted and redelivered.

- **Versions never accessed at the organization** are deleted. "Accessed" means a member of the care team opened the version's **content**, as recorded in the audit log. Access under earlier grants counts too.
- **List views don't count as access.** A list of received records shows only metadata: category, authoring organization and date. It shows no clinical title or content, so it doesn't count as access. Opening a record does. This keeps the seal-or-delete rule meaningful, at the cost of one click per received record. Received records are the minority of a chart, and the organization's own records are unaffected.
- **Versions that were accessed** are **sealed**:
  - they are hidden from all clinical views;
  - they can be read only through an explicit **medico-legal access**, such as defending a complaint or reviewing the care given. A medico-legal access requires a stated justification, is audited, and notifies the patient. It uses the same mechanism that break-glass access will use;
  - they are kept for a retention period set by organization or jurisdiction policy. Glanis does not set this period globally.
- **Unsealing:** a later grant that covers a sealed version makes it visible to clinicians again.
- **Foundation scope:** Foundation builds the sealed state and its audit events. The interface for reading sealed records through medico-legal access ships with the break-glass ADR.
- **Disclosure record:** the node records exactly which versions were disclosed under each grant, so every delete or seal decision can be audited.
- **Informed consent:** the patient is told at the moment of granting that records a clinic has used may be kept, sealed, for that clinic's legal retention period. Their consent is then informed, not illusory.

### 8. Transparency

Each of the following produces an audit event:

- a request, a decision, a grant or a revocation;
- a delivery, or an update to a delivered record;
- an access to received records;
- a seal, a deletion or a purge;
- a medico-legal access.

Each of these events appears in the patient's app.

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
- Discovery reveals that a category exists. Even with categories hidden by default and sensitive records left out, a patient may not realize what a visible category reveals. The manifest UI needs careful design.
- Records missing from a partial grant can mislead a clinician. Showing the scope (§5) reduces this risk but doesn't remove it.
- Some jurisdictions may require consent even for access within an organization, so the rule in §1 may need overrides per jurisdiction. That is a future localization concern.
- Sealing depends on the receiving node enforcing it and logging every access. The signed audit checkpoints the patient keeps ([ADR-0002](./0002-patient-custody-and-sync.md) §5) let an auditor detect a rewritten log. They can't reveal an access the node never logged.

## Follow-ups

- ADR: break-glass access, using the same audited-access mechanism as medico-legal access to sealed records.
- ADR: patient identity, linking and device recovery (prerequisite for building use cases 3 and 4).
- UX spec: request and approval screens, including the audience, withheld-record warnings and the retention disclosure.
