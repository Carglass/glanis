import type { CryptoShape } from "../src/crypto";
import { utf8Encode } from "../src/encoding";
import type { Argon2idShape } from "../src/recovery";

/** Fast deterministic stand-in for Argon2id. Tests only: it adds no work factor. */
export const fastArgon2 = (crypto: CryptoShape): Argon2idShape => ({
  name: "test-fast",
  derive: async (password, salt, params) => crypto.hkdf(password, salt, utf8Encode("glanis-test-kdf"), params.length),
});
