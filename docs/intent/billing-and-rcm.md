# Minimal Revenue Cycle Management (RCM) & Billing

## Why This Exists

A clinic cannot stay open if clinical care does not turn cleanly into reimbursement or patient invoicing. At the same time, billing rules vary sharply between countries—and even between payers within a country—so embedding billing mechanics into the clinical core would undermine Glanis’s borderless mission ([vision.md](../vision.md), Principle 2).

Glanis therefore keeps **clinical data capture** in the Medical Data Core and treats **billing and minimal RCM as a separate module anchored on signed Encounters**.

---

## Core Principle: Clinical Core vs. Billing Boundary

- **The Core captures clinical truth:** Clinicians document care, prioritized coded diagnoses, performed procedures, and visit context on an `Encounter` and sign it.
- **Billing observes signed encounters:** When an encounter is signed, the billing module (or external Practice Management export) receives a clean, billing-ready clinical summary—so billers never re-key clinical codes and clinical workflows stay free of payer-specific clutter.
- **Separate lifecycles:** The clinical `Encounter` ends at `signed`. Billing tracks its own downstream states (such as `charge_ready → submitted → settled / rejected`) without modifying or reopening the signed clinical record.
- **Optional & replaceable:** Direct-pay clinics, hospital clinics with existing enterprise billing, and US or EU independent practices can either enable a regional Glanis RCM module or export encounter charges directly to an external Practice Management (PM) system.

---

## Persona & Access Boundary

| Persona | Primary Jobs | Access Boundary |
| --- | --- | --- |
| **Biller / billing staff** | Review charges produced from signed encounters, verify patient coverage/entitlement, submit claims or generate invoices, and resolve data/coding rejections | Sees patient demographics, coverage/payer details, encounter billing summaries, and necessary coding documentation. Does not author clinical records and does not have unrestricted access to unrelated longitudinal clinical history. |

---

## Minimal RCM Capabilities

### 1. Coverage & Payer / Entitlement Tracking
- **Patient coverage profile:** Capture payer/insurer, plan or scheme, member/beneficiary identifier, subscriber details, and priority (e.g., primary and secondary coverage, or self-pay).
- **Regional adaptability:**
  - **US:** Commercial insurers, Medicare, and Medicaid, with optional real-time eligibility verification at booking or check-in stored on the coverage record with a timestamp.
  - **EU:** National statutory health insurance schemes, complementary insurance (e.g., *mutuelle* / private top-up), cross-border European entitlement (e.g., EHIC), or direct self-pay.

### 2. Encounter-Based Charge Capture
- **Anchored on signed encounters:** Every charge references the originating signed `Encounter`, clinician, service date, and clinic location.
- **Clinical-to-billing linkage:** Each charge line carries:
  - One or more **regional procedure / visit / tariff codes** (e.g., US E/M levels and CPT/HCPCS + modifiers; EU national act/tariff codes or practice fee-schedule items).
  - **Diagnosis pointers** linking each charge line to the encounter’s prioritized coded diagnoses (when required by the payer/country).
  - **Units and fee** derived from the clinic’s configurable fee schedule or statutory tariff table.
- **Pre-submission validation:** Flag or block incomplete charges before they leave the clinic (e.g., missing diagnosis pointer, missing visit/procedure code, or missing active coverage) so errors are caught while the visit is still fresh.

### 3. Biller Charge Queue & Claim / Invoice Output
- **Unified charge queue:** Signed encounters automatically create `charge_ready` items in the biller queue, filterable by status, age, clinician, and payer.
- **Coding queries back to clinicians:** When documentation is ambiguous or missing a required detail, billers can route a structured query task into the clinician’s in-basket ([orders-prescribing-and-in-basket.md](./orders-prescribing-and-in-basket.md)) without editing the clinical record directly.
- **Two supported output paths:**
  1. **External PM / billing export:** Export clean, structured encounter charges to an external practice-management system or billing service with zero manual re-keying.
  2. **Regional submission / invoicing:** Plug in country-specific submission adapters—such as a US clearinghouse for electronic professional claims, EU national electronic billing / teletransmission schemes, or compliant printable/PDF patient invoices and superbills.

---

## Out of Scope for Minimal RCM (P1+)

- Full accounts receivable (AR) ledger and aging collections.
- Automated electronic remittance / payment posting and reconciliation.
- End-to-end payer denial and appeals workflow management.
- Patient billing portals, payment-plan management, and automated statements.
- Prior authorization workflows.

---

## Success Criteria

| Metric | Target |
| --- | --- |
| **Charge lag** (visit signed → `charge_ready`) | Median < 24 hours |
| **Claims / submissions rejected for data errors** | < 5% |
| **Manual clinical re-keying by billers** | Zero re-keying of diagnoses or procedures captured at encounter close |
