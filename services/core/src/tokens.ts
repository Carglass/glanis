import { bytesToHex, type CryptoShape, digest, utf8Encode } from "@glanis/domain";

/** Bearer tokens and link codes are stored only as SHA-384 hashes (ADR-0009 §1). */
export const hashSecret = (crypto: CryptoShape, secret: string): string => digest(crypto, utf8Encode(secret));

export const randomToken = (crypto: CryptoShape) => bytesToHex(crypto.randomBytes(32));

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

/** A short, human-typeable one-time code (ADR-0007): 10 chars from a 30-symbol alphabet, about 49 bits. */
export function randomLinkCode(crypto: CryptoShape): string {
  let code = "";
  while (code.length < 10) {
    for (const b of crypto.randomBytes(16)) {
      // Rejection sampling keeps every symbol equally likely.
      if (b < 240 && code.length < 10) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
    }
  }
  return code;
}
