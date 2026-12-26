import type { DenialReason } from "@glanis/domain";

const OUTSIDE_GRANT = "The clinic refused records outside your grant";
const GRANT_ENDED = "The clinic refused records because your grant had ended";
const UNVERIFIED = "The clinic refused records because it could not verify them";
const NOT_CURRENT = "The clinic refused records that were corrected or withdrawn";
const REFUSED = "The clinic refused records from your device";

const REASON_TEXT: Record<DenialReason | "version-held-for-another-patient", string> = {
  "version-held-for-another-patient":
    "The clinic could not add records you shared because it already holds them in another chart. It may have two charts for you. Ask the clinic to check.",
  "category-not-granted": OUTSIDE_GRANT,
  "sensitivity-not-granted": OUTSIDE_GRANT,
  "patient-restricted": "The clinic refused records you chose to restrict",
  "grant-expired": GRANT_ENDED,
  "grant-revoked": GRANT_ENDED,
  "grant-replaced": GRANT_ENDED,
  "grantee-link-invalid": UNVERIFIED,
  "grant-signature-invalid": UNVERIFIED,
  "record-signature-invalid": UNVERIFIED,
  "subject-chain-invalid": UNVERIFIED,
  "record-retracted": NOT_CURRENT,
  "version-entered-in-error": NOT_CURRENT,
  "version-superseded": NOT_CURRENT,
  "own-record": REFUSED,
};

/** The Activity line for a `delivery-rejected` event: each distinct explanation its reasons call for. */
export function describeRefusal(details: Readonly<Record<string, unknown>>): string {
  const rejected: unknown[] = Array.isArray(details.rejected) ? details.rejected : [];
  const texts = new Set<string>();
  for (const item of rejected) {
    const reasons = (item as { reasons?: unknown } | null)?.reasons;
    for (const reason of Array.isArray(reasons) ? reasons : []) {
      texts.add(Object.hasOwn(REASON_TEXT, reason) ? REASON_TEXT[reason as DenialReason] : REFUSED);
    }
  }
  return texts.size ? [...texts].join("\n") : REFUSED;
}
