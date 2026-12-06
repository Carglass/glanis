import { AES_256_GCM, bytesToHex, type CryptoShape, concatBytes, utf8Encode } from "@glanis/domain";
import * as Effect from "effect/Effect";
import { AttachmentError, type AttachmentStoreShape } from "./services";

/** Raw file storage for sealed attachments: a private directory on a device, memory in tests. */
export interface BlobStore {
  write(name: string, bytes: Uint8Array): Promise<void>;
  /** `null` when there is no such file. */
  read(name: string): Promise<Uint8Array | null>;
  remove(name: string): Promise<void>;
  list(): Promise<string[]>;
}

export function memoryBlobStore(): BlobStore & { readonly files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    write: async (name, bytes) => {
      files.set(name, bytes.slice());
    },
    read: async (name) => files.get(name)?.slice() ?? null,
    remove: async (name) => {
      files.delete(name);
    },
    list: async () => [...files.keys()],
  };
}

const VALID_ATTACHMENT_ID = /^[0-9a-f]{32}$/;

/** Maximum attachment size accepted by admission, backup export, and backup restore (128 MiB). */
export const MAX_ATTACHMENT_BYTES = 128 * 1024 * 1024;

const requireValidId = (id: string): Effect.Effect<void, AttachmentError> =>
  VALID_ATTACHMENT_ID.test(id)
    ? Effect.void
    : Effect.fail(new AttachmentError({ reason: "io", message: `Invalid attachment id: ${id}` }));

/**
 * Encrypted attachments (ADR-0010 §2): each file gets a fresh random AES-256-GCM key and nonce;
 * the file is `nonce ‖ ciphertext ‖ tag`, authenticated with its own ID. The key goes back to the
 * caller, which keeps it only in the (SQLCipher) wallet row that refers to the file.
 */
export function makeAttachmentStore(blobs: BlobStore, crypto: CryptoShape): AttachmentStoreShape {
  const io = <A>(what: string, f: () => Promise<A>) =>
    Effect.tryPromise({
      try: f,
      catch: (e) => new AttachmentError({ reason: "io", message: `${what}: ${e instanceof Error ? e.message : e}` }),
    });
  return {
    put: (bytes, requestedId) =>
      Effect.gen(function* () {
        const id = requestedId ?? bytesToHex(crypto.randomBytes(16));
        yield* requireValidId(id);
        if (bytes.length > MAX_ATTACHMENT_BYTES) {
          return yield* new AttachmentError({
            reason: "io",
            message: `Attachment exceeds maximum size of ${MAX_ATTACHMENT_BYTES} bytes`,
          });
        }
        const key = crypto.randomBytes(AES_256_GCM.keyLength);
        const nonce = crypto.randomBytes(AES_256_GCM.nonceLength);
        const sealed = crypto.aeadEncrypt(key, nonce, bytes, utf8Encode(id));
        yield* io("attachment write", () => blobs.write(id, concatBytes(nonce, sealed)));
        return { id, key };
      }),
    get: (id, key) =>
      Effect.gen(function* () {
        yield* requireValidId(id);
        const file = yield* io("attachment read", () => blobs.read(id));
        if (!file) return yield* new AttachmentError({ reason: "not-found", message: `No attachment ${id}` });
        return yield* Effect.try({
          try: () =>
            crypto.aeadDecrypt(
              key,
              file.subarray(0, AES_256_GCM.nonceLength),
              file.subarray(AES_256_GCM.nonceLength),
              utf8Encode(id),
            ),
          catch: () => new AttachmentError({ reason: "corrupt", message: `Attachment ${id} does not authenticate` }),
        });
      }),
    remove: (id) =>
      Effect.gen(function* () {
        yield* requireValidId(id);
        yield* io("attachment remove", () => blobs.remove(id));
      }),
  };
}
