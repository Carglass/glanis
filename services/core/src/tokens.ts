import { sha256Hex } from "@glanis/domain";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";

/** Bearer tokens and link codes are stored only as SHA-256 hashes. */
export const hashSecret = (secret: string) => sha256Hex(secret);

export const randomToken = () => bytesToHex(randomBytes(32));

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

/** A short, human-typeable one-time code (ADR-0007): 10 chars from a 30-symbol alphabet, about 49 bits. */
export function randomLinkCode(): string {
  let code = "";
  while (code.length < 10) {
    for (const b of randomBytes(16)) {
      // Rejection sampling keeps every symbol equally likely.
      if (b < 240 && code.length < 10) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
    }
  }
  return code;
}
