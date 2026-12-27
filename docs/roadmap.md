# From a signed visit to a paperless practice

**Build one lab order all the way through follow-up next.** The team should be able to see whether the lab got the order, who is chasing the result and who reviewed it. This gives the in-basket its first real job. Imaging, referrals and refills can then reuse ownership, delivery tracking and review.

This proposed order follows the [product intent](intent/README.md) and [vision](vision.md). It assumes one single-site primary-care practice with 1–10 clinicians and an external practice management (PM) system. Choose the clinic and jurisdiction in step 0. Start interoperability with the pilot’s real connections and two independent Glanis nodes. Broader international exchange comes later so the team can prove a complete clinic day first.

## Sequence at a glance

Read down the middle column for a single team. The last column shows what can start early and when it must be ready.

| Step | Deliver in this order | Parallel work and deadlines |
| --- | --- | --- |
| 0 | Choose a feasible clinic and map a busy day | Start partner approvals, content licensing and device testing immediately |
| 1 | Complete one lab workflow with a simulated lab | Start PM export and independent-node sharing |
| 2 | Connect the lab, handle imaging and referrals, unify team work and deliver PM export | Start staff access and pilot localization. Finish node trust before prescribing |
| 3 | Prove shared-history safety, then prescribing and refills | Finish partner approvals and prepare recovery drills |
| 4 | Complete access controls, localization and downtime support | Rehearse the entire day before live data |
| 5 | Prove four consecutive paperless weeks | Fix observed gaps before expansion |
| 6 | Automate document and fax intake first, then migrate legacy charts | Reuse summary mappings for international exchange |
| 7 | Expand portability and regional coverage, billing and practice scope | Billing can proceed independently of the second region. Optional AI follows working human workflows |

## What to keep

At revision `77bbfba`, the [app journeys](../e2e/tests/) and [clinic-day test](../services/core/src/test/clinic-day.e2e.test.ts) cover registration, scheduling, walk-ins, app check-in, rooming, structured notes, signing, amendments and wallet sync. [Sharing tests](../services/core/src/test/foundation.e2e.test.ts) exercise discovery, consent, delivery, revocation, sealing and patient audit across two organizations on one node.

The [order editor](../apps/clinician-web/src/encounters/DocumentationPanel.tsx) captures lab, imaging, referral and prescription entries. [Signing](../services/core/src/services/encounters/sign-off-plan.ts) publishes them as care-plan or medication records. [Result release](../services/core/src/test/result-release.test.ts) supports holds on signed records. **Signing does not establish delivery. Release does not establish review.** Use synthetic patients through rehearsal, including for today’s prescription entries that can create active medications without interaction checks.

## 0. Choose the pilot and start external approvals

Walk a busy day with the desk, nurse, clinician, admin, biller and patient. Identify order destinations, refill sources, languages, legacy charts and every handoff that still needs paper or re-entry.

- Confirm a viable prescribing route, including any mandatory e-prescribing accreditation, before committing to the clinic. Start lab, pharmacy, drug safety and terminology agreements and sandbox access. Check whether the PM accepts clinical procedure codes or requires regional charge codes.
- Trial [iOS and Android connectivity](deployment.md) through production-equivalent ingress. Agree on recovery objectives and pilot measures. Begin with test codes and a simulated lab while approvals proceed. Load maintained catalogs through the [terminology provider](../services/core/src/terminology/search.ts) before each integration. The pilot lab needs its order and result codes in step 2. Prescribing needs regional drug products and allergens before interaction checks in step 3.
- Pull forward only the capabilities essential to this clinic’s cutover, such as a bounded chart import, an inbound fax channel or a regional billing path if there is no PM. If a required route is unavailable, change the pilot site or timing.

## 1. Follow one lab from visit to review

Build the first [orders and in-basket workflow](intent/orders-prescribing-and-in-basket.md) in four increments.

1. **Establish who authored the result.** Today [publication](../services/core/src/services/encounters/publication.ts) attributes a signed version to a clinician. Preserve the authenticated external report, its author, source and sensitivity separately from local clinical assessments. Prove a matched, verified report can reach the chart and wallet as unreviewed under immediate release, with verifiable origin and no implied local signature. Hold uncertain provenance for reconciliation. Require an authorized clinician to sign any locally authored interpretation.
2. **Place and track.** Give each coded order its own identity, visit diagnosis, owner and expected return. A clinician can authorize it and issue a localized portable requisition while the visit is open. Signing later references that order once. If the visit is cancelled or retracted, flag outstanding orders for explicit reconciliation with the destination and protect misfiled data. Track draft, placed, resulted, reviewed and cancelled separately from delivery sent, acknowledged or failed.
3. **Receive and reconcile.** Match patient and order before filing. Route ambiguous matches to an owned queue. Preserve units, ranges and abnormal or critical flags. Handle duplicate, late and corrected reports. Reopen review for a material correction.
4. **Review and follow up.** Highlight unreviewed results on the chart and in the clinician’s in-basket. Escalate overdue critical work to coverage. Record attributed, audited acknowledgement and close review in one action, optionally assigning follow-up or sending a signed patient note. Support note delivery in the Patient App and tracked staff contact for unlinked patients. Apply immediate or held release independently of acknowledgement.

**Advance when** failed sends can be retried without duplicates, missing results have an owner, and a covering clinician can resolve an ambiguous match and a corrected critical result. Verify the patient receives the right version at the right time.

## 2. Extend the workflow and hand off signed visits

- Replay step 1 against the pilot lab, including visible failures and recovery for operators. Add coded imaging and referral orders with indications, relevant context and portable output. Let staff securely upload returned reports or PDFs, match patient and order, and route them for clinical review. Reuse the source and release rules from step 1. This handles individual returns before automated intake.
- Bring reconciliation, unsigned reminders, follow-up tasks and staff messages into one role-filtered in-basket. Support individual and pool ownership, reassignment, open/in-progress/done and filters by patient, type, age and urgency. Demonstrate coverage for an absent clinician without exposing chart contents to the desk.
- Deliver the [PM handoff](intent/billing-and-rcm.md) alongside these workflows. Export prioritized diagnoses, including those outside the ongoing problem list, performed procedures, clinician, service date and location only from signed encounters. Map regional charges at the billing boundary if needed. The biller works in the PM. Limit Glanis export operators to delivery status and retry. Prove import, retry, correction and retraction without duplicate charges, re-keying or reopening a signed visit.

**Before step 3**, replace [interim linking and key trust](../README.md) with verified patient enrollment, relinking and organization key management, including operator rotation and revocation. Test two independently operated nodes with separate registries and one wallet. Share an allergy by explicit grant, verify it at the receiving clinic, correct it, revoke access and propagate a subsequent content-free invalidation. No shared roster or global patient identifier.

## 3. Prescribe safely, then handle refills

1. Reconcile local medications and allergies with authorized shared history, showing origin and freshness. Distinguish explicit no-known-allergies from unknown history. Prompt to open relevant received records explicitly. Never reveal withheld categories. Recheck access at prescribing time.
2. Capture coded medication, instructions, quantity, duration and pharmacy. Integrate drug–allergy and drug–drug checks. Record reasons for severe overrides. Demonstrate an unopened shared allergy prompts review and triggers a warning once opened. Revoked access, incomplete history and an unavailable interaction service must never appear as a clear check.
3. Allow clinician authorization before visit closure. Unify medication changes and prescription entries so starts, dose changes, renewals and cancellations update the signed list and wallet exactly once. Track pharmacy delivery and recover failed sends without issuing twice. Use the regional directory and e-prescribing adapter where required. Block ordinary issuance without a mandatory adapter. Permit printable output only where allowed.
4. Route staff-recorded and supported pharmacy refill requests to the in-basket. Approval reuses the checks and renewal flow without re-entry. Return a denial through the originating channel or tracked staff contact.

## 4. Prepare for live care

Complete these capabilities in order before rehearsal. Staff access and localization work can begin in step 2.

1. **Staff and audit.** Add account provisioning and identity-provider binding to [role management](../services/core/src/services/practice.ts). Enforce staff MFA. Test least privilege, deactivation, timeouts, shared-browser cleanup and organization isolation. Cover clinical reads, writes, consent and administration with tamper-evident audit, patient activity and exports filtered by patient or staff member.
2. **Exceptional access.** Configure sealed-record and audit retention. Build justified clinician emergency access, including across trusted nodes when the patient cannot consent. Separately support justified medico-legal review of previously opened, sealed records. Audit each use and disclose who, what, when and why to the patient afterward. Test that neither route enables routine browsing.
3. **Pilot localization.** Localize both apps, portable visit summaries and forms for the clinic’s languages, units and document conventions. Include patients without the app. Validate the full set of regional catalogs. Check US and EU examples against common concepts and precise units. Validate local privacy, residency, release and retention settings, required integrations and applicable vendor agreements.
4. **Continuity.** Build a protected read-only or printable daily schedule and chart summary packet available during outages. Rehearse point-in-time node recovery, key recovery and patient-controlled wallet restore against agreed recovery time and data loss limits. Reconcile access changes before reconnecting and repeat drills regularly.

## 5. Rehearse, then measure the pilot

**Before live data**, pass steps 0–4 and a full-day rehearsal with AI off. Run linked, unlinked and later-linked patients through [the clinic day](intent/clinic-day-and-encounters.md) and [structured chart](intent/structured-clinical-record.md). Include tablet rooming, keyboard charting, sensitivity labels, interrupted autosave, session expiry, cancellations, wrong-patient retraction, vendor failures and downtime recovery. Verify corrections reach the patient and clinics with active covering grants, while content-free invalidations reach every copy holder even after expiry or revocation.

**Before expansion**, meet the [operations criteria](intent/clinic-operations-and-reliability.md).

| Measure | Pilot evidence |
| --- | --- |
| Paperless operation | One clinic completes four consecutive weeks of full days without paper fallback |
| Closure and workload | ≥80% of encounters signed same day. Baseline clinician EHR time per visit at launch and track the downward trend |
| Results and billing | <2% of inbound lab results unmatched when the adapter is active. Zero re-keying of signed diagnoses or procedures |
| Patient custody | Linked patients automatically receive verifiable structured updates after signing |
| Performance and reliability | Chart summary p95 <2 s, terminology search p95 <300 ms, 99.9% monthly clinic-hours availability |

## 6. Automate outside records first after MVP

Start with [document and fax intake](intent/interoperability-and-localization.md) across fax, secure mail and scans. Extend manual filing to unsolicited records. Match or reconcile the patient, categorize, index with provenance, route for review and track closure. Show that a misdirected PDF cannot silently enter a chart. Then parse and map standardized legacy summaries, review duplicates and account for every imported or rejected item.

## 7. Expand beyond the pilot

1. **Portability, then a second region.** Reuse summary mappings to exchange patient-selected records with non-Glanis systems through IPS, US Core and EHDS-aligned adapters. Verify meaning, provenance and consent across languages. Repeat steps 0–5 with the second region’s languages, catalogs, networks, policies and forms. Demonstrate the same clinical core in one US setting and one named EU member state.
2. **Optional billing module.** This can run alongside regional expansion once the step 2 handoff works. Add restricted biller access, coverage priority, self-pay, US eligibility and EU entitlements. Generate charge-ready items from signed visits with regional codes, diagnosis pointers, units, fees and validation. Add a filterable queue, coding queries to clinicians, claims, national submissions or invoices and rejection correction. Keep PM export available. Target median charge lag <24 h, data-error rejections <5% and zero clinical re-keying.
3. **Practice expansion.** Add per-location schedules, rooms and identifiers. Then prioritize electronic imaging and referral delivery and jurisdiction-specific controlled prescribing with required identity proofing. Treat prior authorization, wider decision support and full financial operations as separate future scope decisions.
4. **Optional [local AI](intent/ai-agents-and-assistance.md).** Start with cited chart summaries and on-device patient explanations. Follow with translation, visit and consent preparation, documentation and coding drafts, result summaries, intake preparation, document extraction, routing and billing queries. Each follows its manual workflow. Before building or releasing each feature, document US and EU classification. Require local inference, separate revocable permissions for clinic-authored and shared records, explicit invocation within the user’s rights, patient-visible read audit, citations that respect revoked access and human review of marked drafts. No autonomous decisions, signing or submission. Repeat the complete day with AI disabled.
