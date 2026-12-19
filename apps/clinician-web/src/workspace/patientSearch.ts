import type { Patient } from "@glanis/api-contract";

const PHONE_QUERY_RE = /^[+() .0-9-]+$/;
const HAS_DIGIT_RE = /\d/;
const NON_DIGIT_RE = /\D/g;

/**
 * Matches this clinic's registrations by name, date of birth, MRN, phone or email. A phone-like
 * query also matches ignoring punctuation, so `555-0100` finds `+1 555 0100 222`. Registrations are
 * local to the clinic: there is no search across clinics.
 */
export function patientMatcher(query: string): (p: Patient) => boolean {
  const q = query.trim().toLowerCase();
  if (!q) return () => true;
  const digits = PHONE_QUERY_RE.test(q) && HAS_DIGIT_RE.test(q) ? q.replace(NON_DIGIT_RE, "") : "";
  return (p) =>
    p.displayName.toLowerCase().includes(q) ||
    p.birthDate.toLowerCase().includes(q) ||
    p.email.toLowerCase().includes(q) ||
    p.phone.toLowerCase().includes(q) ||
    p.mrn.toLowerCase().includes(q) ||
    (digits !== "" && p.phone.replace(NON_DIGIT_RE, "").includes(digits));
}
