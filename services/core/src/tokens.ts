import { bytesToHex, type CryptoShape, digest, ONE_TIME_CODE_ALPHABET, utf8Encode } from "@glanis/domain";

/** Bearer tokens and link codes are stored only as SHA-384 hashes. */
export const hashSecret = (crypto: CryptoShape, secret: string): string => digest(crypto, utf8Encode(secret));

export const randomToken = (crypto: CryptoShape) => bytesToHex(crypto.randomBytes(32));

/** A short, human-typeable one-time code. */
export function randomLinkCode(crypto: CryptoShape): string {
  let code = "";
  while (code.length < 10) {
    for (const b of crypto.randomBytes(16)) {
      // Rejection sampling keeps every symbol equally likely.
      if (b < 240 && code.length < 10) code += ONE_TIME_CODE_ALPHABET[b % ONE_TIME_CODE_ALPHABET.length];
    }
  }
  return code;
}
