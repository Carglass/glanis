# Foundation Prototype Findings (ADRs 0001–0004)

This document records friction, ambiguities, contradictions, and surprises discovered while building the Foundation slice prototype across `packages/domain`, `packages/api-contract`, `services/core`, `apps/clinician-web`, and `apps/patient-mobile`. None of the ADRs or `docs/vision.md` were edited; these findings are intended to inform follow-up ADRs and revisions.

---

## 1. `grantCovers` and `canRead` require more context than their listed signatures (ADR-0003 §5, ADR-0002 §2 & §6)

**Issue:** ADR-0003 §5 specifies `grantCovers(G, revocations, replacements, record, labels, restrictions, now)`. Implementing Rule 1 (signature verification and subject chain) and Rule 5 (latest verified version state) as a pure, I/O-free function in `packages/domain` actually requires several additional inputs:

1. **Organization public keys** (for both the originating organization and the grantee organization).
2. **Grantee's `LinkStatement`** (to verify `G.patientRef` → `K_B` and verify `G`, `revocations`, and `replacements`).
3. **Originating organization's `LinkStatement` and dual-signed `DeliveryBinding`** (for cross-organization records).
4. **Evaluator status state** (`supersessionAssertions`, `enteredInErrorAssertions`, `retractedWrongPatientAssertions`, `retractedRecordIds`, and `knownVersions`).
5. **Evaluation mode (`'delivery' | 'held'`)**, because ADR-0003 §5 Rule 5 blocks superseded versions during delivery whereas ADR-0002 §2 keeps already-held superseded versions readable in marked history while rules 1–4 hold.
6. For `canRead(reader, G, …)`, the grantee **`Organization`** (specifically its `careTeam` membership list) is needed to verify care-team membership purely.

**What we did:** Kept the 7 positional parameters and added an explicit `GrantEvaluationContext` parameter (defaulting `mode` to `'delivery'`), plus `evaluateGrantCovers` / `evaluateCanRead` returning structured `GrantDenialReason[]` values so ingest rejections and denied-access audit events are explainable.

**Recommendation:** Document the evaluation context object and the `'delivery'` vs `'held'` distinction directly in a follow-up or amendment to ADR-0003 §5.

---

## 2. Missing signing key specification and irreversibility of `PatientRestriction` (ADR-0002 §1 & §6, ADR-0004 §4)

**Issue (a) — Which key signs a restriction?**
ADR-0002 §6 requires per-organization patient keys (`K_A`, `K_B`) that are never reused across organizations. ADR-0003 §5 explicitly specifies that `Grant` and `Revocation` are signed with `K_B`. Neither ADR-0002 nor ADR-0004 specifies which key signs a `PatientRestriction`:
- Signing once with `K_A` (the key for the record's authoring organization) produces one canonical signed restriction per record version. Any receiving organization B can verify `K_A` because B already received and verified A's `LinkStatement` and the dual-signed `DeliveryBinding` alongside the record.
- Alternatively, signing a per-recipient restriction with `K_B` binds directly to B's subject without re-checking `K_A`, at the cost of minting a separate signed restriction object per receiving organization.

**Issue (b) — Can a patient remove their own restriction?**
ADR-0004 §4 states that patients cannot remove clinician-set labels, and that patient restrictions are signed overlays mirrored to holding organizations, but does not specify whether or how a patient can later *lift* their own `patient-restricted` exclusion or patient-added sensitivity label. With append-only signed restriction objects, a restriction applied to a receiving node is effectively permanent unless a `RestrictionRemoval` or versioned/superseding restriction overlay is defined.

**What we did:** Signed `PatientRestriction` with `K_A` (the authoring org's patient key) and allowed `grantCovers` to accept valid restrictions signed by either `K_A` or `K_B`. In the patient UI prototype, un-restricting removes the local restriction only and does not un-restrict already-mirrored copies at receiving nodes.

**Recommendation:** Address restriction signing keys and restriction removal/supersession semantics in the identity/linking ADR or an ADR-0004 follow-up.

---

## 3. Tension between "accessed → sealed, unaccessed → deleted" and low-click-fatigue clinical UX (ADR-0003 §7 vs. vision.md Principle 3)

**Issue:** ADR-0003 §7 defines `"Accessed"` as *"the version's content was shown to a member of the care team, as recorded in the audit log."*
- In a modern clinical UI (`vision.md` Principle 3: low click fatigue, clear longitudinal summaries), opening a patient's chart typically displays the active medication and allergy list immediately.
- If the list endpoint renders clinical titles/summaries immediately, then **every delivered record in that list is marked accessed on first page load** — meaning revocation almost always seals everything and rarely deletes anything.
- Conversely, to exercise both branches of ADR-0003 §7 honestly in the prototype, `GET /received` returns record envelopes (category, origin, status) and requires clicking **"View Clinical Content"** (`POST /received/:versionId/access`) to reveal the content and log `record-accessed`. That makes the seal-vs-delete semantics exact, but introduces extra clicks in the clinician workspace.

**Recommendation:** Clarify in the upcoming UX spec / audit ADR how summary views interact with "accessed" (for example: whether category-level expansion counts as accessing all records rendered in that section, or whether clinicians opt in to viewing a category tab so unopened categories remain unaccessed and deletable).

---

## 4. Node-wide vs. per-organization hash-chained audit log on multi-org nodes (ADR-0002 §5 & ADR-0003 §1)

**Issue:** ADR-0003 §1 makes the **organization** (not the node) the consent boundary and explicitly supports multiple organizations on one node. Meanwhile, ADR-0002 §5 says *"each node keeps an append-only, hash-chained audit log"* and *"each feed batch carries a checkpoint signed by the organization: the sequence number, chain-head hash and timestamp."*

On a multi-organization node (Org A + Org B sharing one core), a single node-wide chain produces two subtle problems:
1. Org A signs checkpoints over sequence numbers and chain-head hashes that advance due to Org B's private events, leaking cross-org activity volume via `seq` gaps.
2. An auditor verifying Org A's checkpoints against the log must inspect the full node-wide log (which contains Org B's events), cutting across the organization boundary established in ADR-0003 §1.

**What we did:** Implemented the literal node-wide hash chain from ADR-0002 §5 with org-signed checkpoints over the current head.

**Recommendation:** Scope the hash-chained audit log **per organization** (or explicitly clarify multi-tenant auditing rules in ADR-0002 §5).

---

## 5. `pregnancy` automatic labeling contradicts `discoverableByDefault` expectations (ADR-0004 §1, §3 & §4)

**Issue:**
- ADR-0004 §1 states: *"each category has a `discoverableByDefault` flag. It is `false` only for `encounters` (§4), because free text can contain anything."*
- ADR-0004 §4 states: *"`pregnancy` records get `sexual-reproductive-health` automatically."*
- ADR-0004 §4's default discovery rule omits a category when *"every record the patient holds in it carries a label or a restriction."*

Because every `pregnancy` record automatically receives `sexual-reproductive-health`, the `pregnancy` category is **never discoverable by default** in practice — even though `CATEGORY_DEFINITIONS.pregnancy.discoverableByDefault` is `true`.

**Recommendation:** This privacy outcome is sensible, but ADR-0004 §1 and §4 should explicitly note that `pregnancy` is effectively hidden from default discovery due to its automatic sensitivity label so implementers and UX designers aren't surprised.

---

## 6. Time-based expiry and patient-app knowledge of "does Org B still hold this version?" (ADR-0003 §6 & §7, ADR-0002 §1)

**Issue:**
- ADR-0003 §7 states that expiry takes effect when its time is reached (no acknowledgement needed), sealing accessed records and deleting unaccessed records.
- ADR-0003 §6 and ADR-0002 §1 require the patient app to forward content-less updates (supersessions, late clinician labels, patient restrictions) **only** to organizations that still hold the version (sealed copies included).
- In practice, if a node evaluates expiry lazily on read/inspect (rather than via a background sweeper), `record-sealed` / `record-deleted` events are not emitted promptly at `expiresAt`. Even with a sweeper, until the patient app syncs those audit events, it does not know which previously delivered versions were deleted vs. sealed on expiry — which affects both restriction mirroring and whether a future grant needs to redeliver deleted versions or merely unseal held ones.

**What we did:**
- On revocation, `applyRevocation` returns `sealedVersionIds` and `deletedVersionIds` immediately (in addition to logging audit events), allowing the patient app to drop deleted versions from its local "held by Org B" set.
- `applyGrant` automatically unseals already-held sealed records that the new grant covers, and `deliverRecords` is idempotent if a version is already held.
- Expiry is enforced on every read/access/inspection via `reconcileRetention()`, though a production node will also need a periodic background expiry sweeper so deletion happens promptly even when no clinician queries the patient.

---

## 7. Unspecified signed wire objects for `DiscoveryManifest` and request declines (ADR-0003 §3, §5 & §8)

**Issue:** ADR-0003 §5 gives explicit signed schemas for `Grant` and `Revocation`, but leaves the wire format and authentication of `DiscoveryManifest` updates/withdrawals (§3) and request declines (§5, §8) unspecified.

**What we did:** Defined signed `DiscoveryManifest` and `RequestDecline` objects in `packages/domain`, signed with `K_O` (the patient's key for that organization) and verified on the node before updating state or emitting audit events. Withdrawing a manifest is represented cleanly as publishing a signed manifest with `categories: []`.

**Recommendation:** Standardize these alongside `Grant` and `Revocation` in the API contract / identity ADR so all patient-authored state transitions share uniform signature verification.

---

## 8. What turned out cleaner and simpler than expected

- **Shared zero-I/O `packages/domain` (ADR-0001):** Using pure TypeScript + `@noble/ed25519` + `@noble/hashes` with canonical JSON allowed the exact same `grantCovers`, `canRead`, `computeDiscoveryCategories`, `computeWithheldWarnings`, and signature verification code to run identically in Node (`services/core`) and both browser apps (`clinician-web`, `patient-mobile`) with zero drift.
- **Pre-link authoring + per-org pseudonymous subjects (ADR-0002 §6):** Authoring records under a per-org `subject` before the patient links, then syncing from `cursor=0` after linking, required almost no special-case code.
- **Dual-signed `DeliveryBinding` + `LinkStatement` chain (ADR-0002 §6):** The three-part binding (org-signed record, org-signed `LinkStatement`, dual-signed `DeliveryBinding`) was straightforward to implement (~60 lines) and cleanly prevented cross-org correlation without patient consent.
- **Atomic replacement carry-over (ADR-0003 §7):** Treating `replaces` as an atomic re-evaluation over all held records naturally handled narrowing, broadening, unsealing, and clinician-audience changes in one shared `reconcileRetention` routine.
