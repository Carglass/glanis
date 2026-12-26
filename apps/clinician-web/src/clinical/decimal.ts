/**
 * `1,000` is one thousand in some clinics and one in others. A leading zero (`0,125`) or any other
 * number of digits can only be a decimal comma.
 */
const AMBIGUOUS_COMMA = /^-?[1-9]\d{0,2},\d{3}$/;

/** Both ways to write an ambiguous number without a comma, or null when it has one meaning. */
export function ambiguousDecimal(raw: string): { readonly whole: string; readonly decimal: string } | null {
  const s = raw.trim();
  return AMBIGUOUS_COMMA.test(s) ? { whole: s.replace(",", ""), decimal: s.replace(",", ".") } : null;
}

/** A typed decimal (comma accepted), or undefined while it is empty, not a number or ambiguous. */
export function parseDecimal(raw: string): number | undefined {
  const s = raw.trim().replace(",", ".");
  if (s === "" || ambiguousDecimal(raw)) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}
