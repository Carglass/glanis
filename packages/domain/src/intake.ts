import * as Schema from "effect/Schema";
import { canonicalBytes, parseJson } from "./canonical";
import { base64urlDecode, base64urlEncode, utf8Decode } from "./encoding";
import { IsoDate } from "./primitives";

/**
 * An intake card: the registration details a patient chooses to hand a new clinic from their app,
 * so the front desk does not re-key them. It carries only what the patient typed: no identifier,
 * no key and nothing about other clinics, so registering from it keeps each clinic's pseudonymous
 * subject unlinkable. The patient reads it out, shows it or pastes it; nothing is sent anywhere.
 */
export const IntakeCard = Schema.Struct({
  displayName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  birthDate: IsoDate,
  phone: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40))),
  email: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(254))),
});
export type IntakeCard = typeof IntakeCard.Type;

/** Marks the text as an intake card and its format version. */
export const INTAKE_CARD_PREFIX = "glanis-intake-1.";

const decodeCard = Schema.decodeUnknownSync(IntakeCard);

/** The card as one copyable line. Empty optional fields are left out. */
export function encodeIntakeCard(card: IntakeCard): string {
  const clean: Record<string, string> = { displayName: card.displayName.trim(), birthDate: card.birthDate };
  if (card.phone?.trim()) clean.phone = card.phone.trim();
  if (card.email?.trim()) clean.email = card.email.trim();
  return INTAKE_CARD_PREFIX + base64urlEncode(canonicalBytes(decodeCard(clean)));
}

/** The card in `text` (surrounding whitespace allowed), or `null` when it is not a valid card. */
export function decodeIntakeCard(text: string): IntakeCard | null {
  const t = text.trim();
  if (!t.startsWith(INTAKE_CARD_PREFIX)) return null;
  try {
    return decodeCard(parseJson(utf8Decode(base64urlDecode(t.slice(INTAKE_CARD_PREFIX.length)))), {
      onExcessProperty: "error",
    });
  } catch {
    return null;
  }
}
