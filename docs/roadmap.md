# From a synthetic practice to a paperless clinic

**Start with a repeatable day at a fictional primary-care practice.** Carry its unfinished work into tomorrow. Then build one lab order through follow-up, the first new clinical workflow. A team should be able to see whether the lab got the order, who is chasing the result and who reviewed it. Imaging, referrals and refills can reuse those patterns.

This proposed order follows the [product intent](intent/README.md) and [vision](vision.md). Steps 0–5 can run without a partner clinic, vendor credentials or real patient data. Keep the synthetic practice as an open-source companion for development, regression testing, demonstrations, onboarding and evaluation. Seek feedback from clinicians and staff early using fictional cases. A real clinic remains essential to validate usability, adoption and the [pilot criteria](intent/clinic-operations-and-reliability.md).

## Sequence at a glance

| Step | Deliver in this order | Parallel work and deadlines |
| --- | --- | --- |
| 0 | Replay one clinic day and the next morning | Identify likely regional requirements and vendor lead times |
| 1 | Complete one lab workflow with a simulated lab | Start the simulated external practice management (PM) system and a second node |
| 2 | Add imaging, referrals, team work and PM export | Finish two-node sharing before prescribing. Start staff access and localization |
| 3 | Exercise medication safety, prescribing and refills with a simulated pharmacy | Grow the practice to a busy week and introduce failures |
| 4 | Complete access controls, localization and recovery drills | Build up to the full patient panel and measure performance |
| 5 | Rehearse four consecutive weeks of synthetic care | Use the demonstration to recruit a clinic |
| 6 | Connect real partners, rehearse at the site and run a live pilot | Start step 7 while recruiting or awaiting approvals |
| 7 | Automate document and fax intake first, then migrate legacy charts | Reuse summary mappings for international exchange |
| 8 | Expand portability, regional coverage, billing and practice scope | Billing can proceed independently of the second region. Optional AI follows working human workflows |

After step 5, run two efforts independently. Prioritize the live pilot when a clinic is available. Otherwise keep developing steps 7–8 against the synthetic practice. Require real pilot evidence before declaring the MVP successful or expanding live deployments.

## What to keep

At revision `043621c`, the [app journeys](../e2e/tests/) and [clinic-day test](../services/core/src/test/clinic-day.e2e.test.ts) cover registration, scheduling, walk-ins, app check-in, rooming, structured notes, signing, amendments and wallet sync. [Sharing tests](../services/core/src/test/foundation.e2e.test.ts) exercise discovery, consent, delivery, revocation, sealing and patient audit across two organizations on one node.

The [order editor](../apps/clinician-web/src/encounters/DocumentationPanel.tsx) captures lab, imaging, referral and prescription entries. [Signing](../services/core/src/services/encounters/sign-off-plan.ts) publishes them as care-plan or medication records. [Result release](../services/core/src/test/result-release.test.ts) supports holds on signed records. **Signing does not establish delivery. Release does not establish review.** Use synthetic patients through rehearsal, including for today’s prescription entries that can create active medications without interaction checks.

## 0. Make Harbor Family Clinic repeatable

Start from the [development organizations](../services/core/src/seed.ts), [walk-in scenario](../.rapide/features/walk-in.feature) and [Core test clock](../services/core/src/test/testing.ts). Harbor currently has a physician and an admin. Give its simulation a desk and a nurse, a small schedule and a few fictional returning patients with coherent histories. Keep the existing quick tests small.

1. **Replay one day.** Mix a booked patient, a walk-in, a cancellation and a no-show. Use normal staff permissions and patient actions. Room and sign visits, verify a linked wallet, then link a previously unlinked patient. Leave one encounter unsigned. Restart the practice the next morning and confirm the right clinician can find and finish it.
2. **Make failures reproducible.** Record the starting scenario, seed, time and actions. Use a test-only clock shared by the clinic, wallets, simulated partners and local test identity provider as they join the exercise. Advance due work, retries, key refreshes and expiries together. Preserve state across days. Reset to a known start and compare observable outcomes. Exclude the simulation clock controls from production builds.
3. **Keep the exercise isolated.** Generate fictional identities and records from scratch. Label demo data, use disposable stores and test credentials, and block outbound traffic to live services. Keep simulation controls out of production. Drive Glanis through its usual app and API operations. Simulate only the other end of each partner connection.

**Start step 1 once the day and next morning replay reliably.** Add the lab, PM and pharmacy simulators only as their workflows arrive. Base messages and failures on published standards or partner specifications where available. Make each simulator accept, delay, duplicate or reject messages and record what it actually received. Compare those receipts with Glanis’s delivery history. Use test catalogs through the [terminology provider](../services/core/src/terminology/search.ts) and scripted interaction responses. No licensed content or vendor account should be needed to reproduce the exercise.

**Grow toward a representative workload by step 5.** A starting hypothesis is three physicians, two nurses, two receptionists, one admin and a biller working in the external PM. Aim for 3,000 fictional patients, up to five years of history and 60–80 appointments a day. Include linked, unlinked and intermittently connected patients. Generate related visits, medications, results and follow-ups for returning patients. Adjust these assumptions with practitioner feedback. Keep a fast daily scenario alongside the longer regression run.

In parallel, investigate lab, pharmacy, terminology and billing partners, sandbox access, licensing and accreditation in candidate regions. Try [iOS and Android connectivity](deployment.md) early. Record unknowns for the real pilot and keep the local exercise runnable throughout.

## 1. Follow one lab from visit to review

Build the first [orders and in-basket workflow](intent/orders-prescribing-and-in-basket.md) in four increments.

1. **Establish who authored the result.** Today [publication](../services/core/src/services/encounters/publication.ts) attributes a signed version to a clinician. Preserve the authenticated external report, its author, source and sensitivity separately from local clinical assessments. Prove a matched, verified report can reach the chart and wallet as unreviewed under immediate release, with verifiable origin and no implied local signature. Hold uncertain provenance for reconciliation. Require an authorized clinician to sign any locally authored interpretation.
2. **Place and track.** Give each coded order its own identity, visit diagnosis, owner and expected return. A clinician can authorize it and issue a localized portable requisition while the visit is open. Signing later references that order once. If the visit is cancelled or retracted, flag outstanding orders for explicit reconciliation with the destination and protect misfiled data. Track draft, placed, resulted, reviewed and cancelled separately from delivery sent, acknowledged or failed.
3. **Receive and reconcile.** Match patient and order before filing. Route ambiguous matches to an owned queue. Preserve units, ranges and abnormal or critical flags. Handle duplicate, late and corrected reports. Reopen review for a material correction.
4. **Review and follow up.** Highlight unreviewed results on the chart and in the clinician’s in-basket. Escalate overdue critical work to coverage. Record attributed, audited acknowledgement and close review in one action, optionally assigning follow-up or sending a signed patient note. Support note delivery in the Patient App and tracked staff contact for unlinked patients. Apply immediate or held release independently of acknowledgement.

**Advance when** failed sends can be retried without duplicates, missing results have an owner, and a covering clinician can resolve an ambiguous match and a corrected critical result. Verify the patient receives the right version at the right time.

## 2. Extend the workflow and hand off signed visits

- Make the simulated lab lose an acknowledgement after accepting an order. Show the failure to operators and recover without placing it twice. Add coded imaging and referral orders with indications, relevant context and portable output. Let staff securely upload returned reports or PDFs, match patient and order, and route them for clinical review. Reuse the source and release rules from step 1. This handles individual returns before automated intake.
- Bring reconciliation, unsigned reminders, follow-up tasks and staff messages into one role-filtered in-basket. Support individual and pool ownership, reassignment, open/in-progress/done and filters by patient, type, age and urgency. Demonstrate coverage for an absent clinician without exposing chart contents to the desk.
- Deliver the [PM handoff](intent/billing-and-rcm.md) alongside these workflows. Export prioritized diagnoses, including those outside the ongoing problem list, performed procedures, clinician, service date and location only from signed encounters. Map regional charges at the billing boundary if needed. The biller works in the simulated PM. Include a rejected export that is corrected and resubmitted. Limit Glanis export operators to delivery status and retry. Prove import, retry, correction and retraction without duplicate charges, re-keying or reopening a signed visit.

**Before step 3**, replace [interim linking and key trust](../README.md) with verified patient enrollment, relinking and organization key management, including operator rotation and revocation. Run a second fictional practice in another country on a separate node. Test independent keys, separate local registries and one wallet. Share an allergy by explicit grant, verify it at the receiving clinic, correct it, revoke access and propagate a subsequent content-free invalidation. No shared roster or global patient identifier.

## 3. Exercise prescribing and refills with a simulated pharmacy

1. Reconcile local medications and allergies with authorized shared history, showing origin and freshness. Distinguish explicit no-known-allergies from unknown history. Prompt to open relevant received records explicitly. Never reveal withheld categories. Recheck access at prescribing time.
2. Capture coded medication, instructions, quantity, duration and pharmacy. Exercise drug–allergy and drug–drug checks with scripted warnings and outages. Record reasons for severe overrides. Demonstrate an unopened shared allergy prompts review and triggers a warning once opened. Revoked access, incomplete history and an unavailable interaction service must never appear as a clear check.
3. Allow clinician authorization before visit closure. Unify medication changes and prescription entries so starts, dose changes, renewals and cancellations update the signed list and wallet exactly once. Track pharmacy delivery and recover failed sends without issuing twice. Exercise the e-prescribing adapter against a simulated regional directory and pharmacy network. Block ordinary issuance without a mandatory adapter. Permit printable output only where allowed.
4. Route staff-recorded and supported pharmacy refill requests to the in-basket. Approval reuses the checks and renewal flow without re-entry. Return a denial through the originating channel or tracked staff contact.

## 4. Rehearse operations at practice scale

Complete these capabilities using the two fictional practices. Staff access and localization can begin in step 2. Keep two exercises separate. Accelerate the fictional calendar for workflow tests. Verify deployment, performance and recovery in real time on isolated infrastructure using the same fictional workload.

1. **Staff and audit.** Add account provisioning and identity-provider binding to [role management](../services/core/src/services/practice.ts). Enforce staff MFA. Test least privilege, deactivation, timeouts, shared-browser cleanup and organization isolation. Cover clinical reads, writes, consent and administration with tamper-evident audit, patient activity and exports filtered by patient or staff member.
2. **Exceptional access.** Configure sealed-record and audit retention. Build justified clinician emergency access, including across trusted nodes when the patient cannot consent. Separately support justified medico-legal review of previously opened, sealed records. Audit each use and disclose who, what, when and why to the patient afterward. Test that neither route enables routine browsing.
3. **Regional rehearsal.** Localize both apps, portable visit summaries and forms for the clinic’s languages, units and document conventions. Include patients without the app. Check US and EU examples against common concepts and precise units. Exercise different privacy, residency, release and retention settings.
4. **Continuity.** Build a protected read-only or printable daily schedule and chart summary packet available during outages. Rehearse point-in-time node recovery, key recovery and patient-controlled wallet restore against provisional recovery time and data loss limits. Reconcile access changes before reconnecting and repeat drills regularly.

**Real-time verification.** Run the unmodified [production build](deployment.md) with development mode off and no clock overrides. Use PostgreSQL with separate roles and row-level security, sealed key custody, OIDC and MFA with a local identity provider, and mutual TLS between nodes. Measure point-in-time recovery and repeat a busy morning with the full fictional panel and a synthetic catalog sized like a regional deployment. Record p95 chart and terminology search times under concurrent use.

## 5. Run four synthetic weeks without resetting

Use the accelerated test clock to run a day, then a week, then four consecutive weeks with AI off. Run linked, unlinked and later-linked patients through [the clinic day](intent/clinic-day-and-encounters.md) and [structured chart](intent/structured-clinical-record.md). Include tablet rooming, keyboard charting, sensitivity labels, interrupted autosave, session expiry, cancellations, wrong-patient retraction, vendor failures and downtime recovery. Verify corrections reach the patient and clinics with active covering grants, while content-free invalidations reach every copy holder even after expiry or revocation.

| Week | Introduce | Check what survives into the next day |
| --- | --- | --- |
| 1 | Busy schedules, rescheduling, no-shows, late signing and delayed labs | Every open encounter and outstanding order still has an accountable owner |
| 2 | A clinician on leave, a corrected critical result and refill requests | Coverage receives the right work, and review or denial reaches the intended recipient |
| 3 | A patient changes clinics, grants access, then revokes it while a device is offline | Reconnection respects the grant history and removes access to withdrawn content |
| 4 | Lab delays, pharmacy retries, rejected PM exports and a node outage | Recovery accounts for every message and avoids duplicate orders, prescriptions and charges |

**Pass the workflow rehearsal** when the same inputs reproduce the expected outcomes, every outstanding item has an owner and next action, and no scripted case requires manual database repair. Reconcile orders, reviews, wallet updates and exports against the scenario’s expected events. Record backlog age and simulated signing and match rates. Keep deliberately injected failures separate from routine workload statistics. Save failed cases for regression tests.

**Pass the real-time checks separately.** Repeat step 4’s deployment exercise with the release under test. Meet the recovery objectives and the p95 budgets of <2 seconds for chart summaries and <300 ms for terminology searches. Keep both sets of results separate from the live scorecard.

Scripted actions cannot establish clinician time, signing rates, safety or adoption. Simulated match rates reflect the errors we chose to inject. A small starter catalog cannot establish search performance at scale, and accelerated time cannot establish monthly availability.

## 6. Recruit a clinic and validate live care

1. **Choose a site.** Demonstrate the four-week run and walk through a busy day with the actual desk, nurse, clinician, admin, biller and patient. Compare their workload, languages, handoffs, prescribing obligations and PM import requirements with Harbor’s assumptions. Add newly discovered cases to the fictional practice without copying patient data. Pull forward only necessary cutover work such as bounded chart import, inbound fax or a regional billing path if there is no PM.
2. **Validate real partners with test data.** Confirm a viable prescribing route and required approvals. Load maintained regional lab, drug and allergen catalogs before testing their integrations. In a separate test environment, connect the site’s actual lab, drug safety, pharmacy directory, e-prescribing and billing integrations through the same boundaries used in rehearsal. Replay the relevant cases against partner test endpoints, including failure recovery and any required regional charge mapping. Resolve discrepancies before live use. A scripted interaction check cannot qualify a prescribing system.
3. **Rehearse the site’s release before live data.** Require successful partner tests from step 6.2 and repeat both step 5 checks for the proposed release and site configuration. Include newly discovered cases and every workflow moved forward for launch. Recheck chart summary p95 <2 s and search p95 <300 ms with the full site catalogs and expected load. Verify local privacy, hosting, retention and release rules, vendor agreements, staff identity and MFA, enrollment and key trust, real-device sync and site-specific recovery objectives.
4. **Run a full day with clinic staff.** Use the production build, a disposable database, fictional patients, test identities and keys, only partner test endpoints and AI disabled. Exercise service loss, fallback and recovery. Agree when to halt the pilot. Defer launch if an approval, integration, rehearsal or safety check is missing.
5. **Start live care in a clean environment.** Provision a fresh production database, new organization keys and verified production credentials. Before the first live visit, verify the approved release, site catalogs and live partner endpoints. Exclude all rehearsal data, test identities, test keys, simulator connections and partner test endpoints. Reconcile any authorized real chart import separately.
6. **Before expanding live use**, meet the [operations criteria](intent/clinic-operations-and-reliability.md) at the real clinic. Repeat the four-week observation in real time and investigate gaps with the team.

| Measure | Pilot evidence |
| --- | --- |
| Paperless operation | One clinic completes four consecutive weeks of full days without paper fallback |
| Closure and workload | ≥80% of encounters signed same day. Baseline clinician EHR time per visit at launch and track the downward trend |
| Results and billing | <2% of inbound lab results unmatched when the adapter is active. Zero re-keying of signed diagnoses or procedures |
| Patient custody | Linked patients automatically receive verifiable structured updates after signing |
| Performance and reliability | Chart summary p95 <2 s, terminology search p95 <300 ms, 99.9% monthly clinic-hours availability |

## 7. Automate outside records first after the core day works

Start with [document and fax intake](intent/interoperability-and-localization.md) across fax, secure mail and scans. Extend manual filing to unsolicited records. Match or reconcile the patient, categorize, index with provenance, route for review and track closure. Show that a misdirected PDF cannot silently enter a chart. Then parse and map standardized legacy summaries, review duplicates and account for every imported or rejected item.

## 8. Expand beyond the first practice

1. **Portability, then a second region.** Reuse summary mappings to exchange patient-selected records with non-Glanis systems through IPS, US Core and EHDS-aligned adapters. Verify meaning, provenance and consent across languages. Rehearse steps 0–5 with the second region’s languages, catalogs, networks, policies and forms, then repeat step 6 there. Demonstrate the same clinical core in one US setting and one named EU member state.
2. **Optional billing module.** This can run alongside regional expansion once the step 2 handoff works. Add restricted biller access, coverage priority, self-pay, US eligibility and EU entitlements. Generate charge-ready items from signed visits with regional codes, diagnosis pointers, units, fees and validation. Add a filterable queue, coding queries to clinicians, claims, national submissions or invoices and rejection correction. Keep PM export available. Target median charge lag <24 h, data-error rejections <5% and zero clinical re-keying.
3. **Practice expansion.** Add per-location schedules, rooms and identifiers. Then prioritize electronic imaging and referral delivery and jurisdiction-specific controlled prescribing with required identity proofing. Treat prior authorization, wider decision support and full financial operations as separate future scope decisions.
4. **Optional [local AI](intent/ai-agents-and-assistance.md).** Start with cited chart summaries and on-device patient explanations. Follow with translation, visit and consent preparation, documentation and coding drafts, result summaries, intake preparation, document extraction, routing and billing queries. Each follows its manual workflow. Before building or releasing each feature, document US and EU classification. Require local inference, separate revocable permissions for clinic-authored and shared records, explicit invocation within the user’s rights, patient-visible read audit, citations that respect revoked access and human review of marked drafts. No autonomous decisions, signing or submission. Repeat the complete day with AI disabled.
