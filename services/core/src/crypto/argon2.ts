import { argon2, argon2Sync } from "node:crypto";
import type { Argon2idParams, Argon2idShape } from "@glanis/domain";

const options = (password: Uint8Array, salt: Uint8Array, params: Argon2idParams) => ({
  message: password,
  nonce: salt,
  parallelism: params.p,
  tagLength: params.length,
  memory: params.m,
  passes: params.t,
});

/** Argon2id on OpenSSL through `node:crypto`: byte-identical to `@noble/hashes`. */
export function argon2idNodeSync(password: Uint8Array, salt: Uint8Array, params: Argon2idParams): Uint8Array {
  return new Uint8Array(argon2Sync("argon2id", options(password, salt, params)));
}

export const argon2idNode: Argon2idShape = {
  name: "node:crypto",
  derive: (password, salt, params) =>
    new Promise((resolve, reject) =>
      argon2("argon2id", options(password, salt, params), (error, key) =>
        error ? reject(error) : resolve(new Uint8Array(key)),
      ),
    ),
};
