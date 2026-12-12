import { describe, expect, it } from "vitest";
import {
  BACKUP_CHUNK_SIZE,
  BACKUP_FORMAT,
  BackupError,
  ContainerReader,
  ContainerWriter,
  DMK_ENVELOPE_FORMAT,
  openContainerSync,
  sealContainer,
} from "./backup";
import { canonicalBytes, parseJson } from "./canonical";
import { makeCryptoNoble } from "./crypto-noble";
import { concatBytes, utf8Decode, utf8Encode } from "./encoding";
import { followOrgKeyChain, OrgKeyChainError, type OrgKeyRotation } from "./identity";
import type { OrganizationId } from "./primitives";
import { formatRecoveryCode, parseRecoveryCode, RecoveryError, recoveryKeysFromMaster } from "./recovery";

const crypto = makeCryptoNoble();
const master = new Uint8Array(64).map((_, i) => i);
const keys = recoveryKeysFromMaster(crypto, master);
const salt = new Uint8Array(16).fill(9);
const options = (format: typeof BACKUP_FORMAT | typeof DMK_ENVELOPE_FORMAT = BACKUP_FORMAT) => ({
  format,
  salt,
  recoveryPublicKey: keys.publicKey,
  psk: keys.psk,
  createdAt: "2026-12-06T10:00:00.000Z",
});
const pattern = (n: number) => new Uint8Array(n).map((_, i) => (i * 7) % 251);

/** Splits a container into its prefix (magic, length, header) and framed chunks. */
function frames(file: Uint8Array): { prefix: Uint8Array; chunks: Uint8Array[] } {
  const view = new DataView(file.buffer, file.byteOffset);
  let offset = 12 + view.getUint32(8);
  const prefix = file.subarray(0, offset);
  const chunks: Uint8Array[] = [];
  while (offset < file.length) {
    const len = view.getUint32(offset);
    chunks.push(file.subarray(offset, offset + 4 + len));
    offset += 4 + len;
  }
  return { prefix, chunks };
}

const reason = (fn: () => unknown) => {
  try {
    fn();
    return "accepted";
  } catch (e) {
    return e instanceof BackupError ? e.reason : String(e);
  }
};

describe("recovery code (ADR-0010 §3)", () => {
  it("round-trips 256 bits as 13 groups of four base32 characters", () => {
    const secret = crypto.randomBytes(32);
    const code = formatRecoveryCode(secret);
    expect(code).toMatch(/^([A-Z2-7]{4}-){12}[A-Z2-7]{4}$/);
    expect(parseRecoveryCode(code)).toEqual(secret);
    expect(parseRecoveryCode(code.toLowerCase().replace(/-/g, " "))).toEqual(secret);
  });

  it("refuses wrong lengths, foreign characters and non-zero padding bits", () => {
    const code = formatRecoveryCode(new Uint8Array(32));
    expect(code.replace(/-/g, "")).toBe("A".repeat(52));
    expect(() => parseRecoveryCode(code.slice(0, -1))).toThrow(RecoveryError);
    expect(() => parseRecoveryCode(`${code.slice(0, -1)}!`)).toThrow(RecoveryError);
    // The last character carries one data bit: "B" sets a padding bit.
    expect(() => parseRecoveryCode(`${code.slice(0, -1)}B`)).toThrow(RecoveryError);
    expect(parseRecoveryCode(`${code.slice(0, -1)}Q`)[31]).toBe(1);
  });
});

describe("backup container (ADR-0010 §3)", () => {
  it("streams multi-chunk payloads with exact 1 MiB chunks and an empty-able final chunk", () => {
    for (const size of [0, 5, BACKUP_CHUNK_SIZE, BACKUP_CHUNK_SIZE + 1, 2 * BACKUP_CHUNK_SIZE + 17]) {
      const payload = pattern(size);
      const writer = new ContainerWriter(crypto, options());
      const parts = [writer.start()];
      // Odd push sizes: chunk boundaries never follow the caller's.
      for (let i = 0; i < size; i += 300_001) parts.push(...writer.push(payload.subarray(i, i + 300_001)));
      parts.push(writer.finish());
      const file = concatBytes(...parts);
      expect(frames(file).chunks.length).toBe(Math.max(1, Math.ceil(size / BACKUP_CHUNK_SIZE)));
      const opened = openContainerSync(crypto, BACKUP_FORMAT, file, keys);
      expect(opened.plaintext).toEqual(payload);
      expect(opened.header.format).toBe(BACKUP_FORMAT);
    }
  });

  it("wipes a cancelled writer and refuses to resume without changing caller buffers", () => {
    let key: Uint8Array | undefined;
    const writer = new ContainerWriter(
      {
        ...crypto,
        hkdf(...args) {
          key = crypto.hkdf(...args);
          return key;
        },
      },
      options(),
    );
    writer.start();
    const bytes = pattern(100);
    writer.push(bytes);
    expect(key?.some(Boolean)).toBe(true);
    writer.destroy();
    expect(key?.some(Boolean)).toBe(false);
    expect(bytes).toEqual(pattern(100));
    expect(() => writer.finish()).toThrow(BackupError);
    expect(() => writer.push(bytes)).toThrow(BackupError);
  });

  it("reads byte by byte", () => {
    const payload = pattern(70_000);
    const file = sealContainer(crypto, options(), payload);
    const reader = new ContainerReader(crypto, BACKUP_FORMAT);
    const out: Uint8Array[] = [];
    for (let i = 0; i < file.length; i += 997) {
      reader.push(file.subarray(i, i + 997));
      for (let e = reader.next(); e; e = reader.next()) {
        if (e.kind === "header") reader.unlock(keys);
        else out.push(e.plaintext);
      }
    }
    reader.end();
    expect(concatBytes(...out)).toEqual(payload);
  });

  it("detects truncation, reordering, splicing, trailing bytes and cross-purpose use", () => {
    const payload = pattern(2 * BACKUP_CHUNK_SIZE + 10);
    const file = sealContainer(crypto, options(), payload);
    const { prefix, chunks } = frames(file);
    const [c0, c1, c2] = chunks as [Uint8Array, Uint8Array, Uint8Array];
    const open = (bytes: Uint8Array, format: typeof BACKUP_FORMAT | typeof DMK_ENVELOPE_FORMAT = BACKUP_FORMAT) =>
      reason(() => openContainerSync(crypto, format, bytes, keys));

    expect(open(file)).toBe("accepted");
    // Dropping the final chunk: every remaining chunk authenticates, but there is no final one.
    expect(open(concatBytes(prefix, c0, c1))).toBe("missing-final");
    expect(open(file.subarray(0, file.length - 5))).toBe("truncated");
    expect(open(file.subarray(0, 20))).toBe("truncated");
    expect(open(concatBytes(prefix, c1, c0, c2))).toBe("chunk-auth-failed");
    expect(open(concatBytes(prefix, c0, c0, c2))).toBe("chunk-auth-failed");
    expect(open(concatBytes(file, new Uint8Array([0])))).toBe("trailing-data");
    expect(open(concatBytes(file, c2))).toBe("trailing-data");
    // A chunk from another backup made with the same recovery keys.
    const other = frames(sealContainer(crypto, options(), payload)).chunks[1] as Uint8Array;
    expect(open(concatBytes(prefix, c0, other, c2))).toBe("chunk-auth-failed");
    // A backup is never a DMK envelope, and the reverse.
    expect(open(file, DMK_ENVELOPE_FORMAT)).toBe("wrong-format");
    const envelope = sealContainer(crypto, options(DMK_ENVELOPE_FORMAT), new Uint8Array(32));
    expect(open(envelope)).toBe("wrong-format");
    // Relabelling an envelope's header as a backup changes the header hash and the HKDF info.
    const relabelled = relabel(envelope, (h) => ({ ...h, format: BACKUP_FORMAT }));
    expect(open(relabelled)).toBe("chunk-auth-failed");
  });

  it("rejects malformed headers before any decryption", () => {
    const file = sealContainer(crypto, options(), pattern(10));
    const open = (bytes: Uint8Array) => reason(() => openContainerSync(crypto, BACKUP_FORMAT, bytes, keys));
    expect(open(relabel(file, (h) => ({ ...h, extra: 1 })))).toBe("header-invalid");
    expect(open(relabel(file, (h) => ({ ...h, kdf: { ...(h.kdf as object), t: 1 } })))).toBe("header-invalid");
    expect(open(relabel(file, (h) => ({ ...h, format: "glanis-backup/v2" })))).toBe("unknown-format");
    expect(open(relabel(file, (h) => ({ ...h, createdAt: "yesterday" })))).toBe("header-invalid");
    expect(
      open(
        relabel(
          file,
          (h) => h,
          (text) => text.replace("{", "{ "),
        ),
      ),
    ).toBe("header-not-canonical");
    const badMagic = file.slice();
    badMagic[0] = 0x58;
    expect(open(badMagic)).toBe("bad-magic");
    const huge = file.slice();
    new DataView(huge.buffer).setUint32(8, 1 << 20);
    expect(open(huge)).toBe("header-too-large");
    const { prefix, chunks } = frames(file);
    const bigChunk = concatBytes(prefix, new Uint8Array([0x00, 0x20, 0x00, 0x00]));
    expect(open(bigChunk)).toBe("chunk-too-large");
    expect(open(concatBytes(prefix, new Uint8Array([0, 0, 0, 3, 1, 2, 3])))).toBe("chunk-invalid");
    expect(chunks.length).toBe(1);
  });

  it("refuses the wrong recovery keys", () => {
    const file = sealContainer(crypto, options(), pattern(10));
    const wrong = recoveryKeysFromMaster(crypto, new Uint8Array(64).fill(1));
    expect(reason(() => openContainerSync(crypto, BACKUP_FORMAT, file, wrong))).toBe("chunk-auth-failed");
    expect(reason(() => openContainerSync(crypto, BACKUP_FORMAT, file, { ...keys, psk: wrong.psk }))).toBe(
      "chunk-auth-failed",
    );
  });

  it("handles view-slicing buffers (like Node Buffer) and 1-byte reader fragments for a full 1 MiB chunk", () => {
    // Reused view-slicing buffer (like Node Buffer.slice): mutating before finish() must not alter sealed bytes.
    class ViewSliceUint8Array extends Uint8Array {
      override slice(start?: number, end?: number): Uint8Array<ArrayBuffer> {
        return this.subarray(start, end);
      }
    }
    const writer = new ContainerWriter(crypto, options());
    const start = writer.start();
    const scratch = new ViewSliceUint8Array([7, 7, 7, 7]);
    const mid = writer.push(scratch);
    scratch.fill(9);
    const fin = writer.finish();
    const openedSmall = openContainerSync(crypto, BACKUP_FORMAT, concatBytes(start, ...mid, fin), keys);
    expect(openedSmall.plaintext).toEqual(new Uint8Array([7, 7, 7, 7]));

    // 1 MiB frame pushed one byte at a time to ContainerReader (exercises argument-limit safety).
    const payload = pattern(BACKUP_CHUNK_SIZE);
    const file = sealContainer(crypto, options(), payload);
    const reader = new ContainerReader(crypto, BACKUP_FORMAT);
    const out: Uint8Array[] = [];
    for (let i = 0; i < file.length; i++) {
      reader.push(file.subarray(i, i + 1));
      for (let e = reader.next(); e; e = reader.next()) {
        if (e.kind === "header") reader.unlock(keys);
        else out.push(e.plaintext);
      }
    }
    reader.end();
    expect(out.length).toBe(1);
    expect(out[0]).toEqual(payload);
  });
});

describe("org key chain return rotation", () => {
  it("fails closed with fork when a key signs a rotation back to an earlier key", () => {
    const orgId = "org-return" as OrganizationId;
    const k1 = crypto.generateSigningKeyPair();
    const k2 = crypto.generateSigningKeyPair();
    const k3 = crypto.generateSigningKeyPair();
    const rot12: OrgKeyRotation = {
      type: "org-key-rotation",
      organizationId: orgId,
      newKeyId: crypto.keyIdOf(k2.publicKey),
      newPublicKey: k2.publicKey,
      validFrom: "2026-02-01T00:00:00.000Z",
    };
    const rot23: OrgKeyRotation = {
      type: "org-key-rotation",
      organizationId: orgId,
      newKeyId: crypto.keyIdOf(k3.publicKey),
      newPublicKey: k3.publicKey,
      validFrom: "2026-03-01T00:00:00.000Z",
    };
    const rot21: OrgKeyRotation = {
      type: "org-key-rotation",
      organizationId: orgId,
      newKeyId: crypto.keyIdOf(k1.publicKey),
      newPublicKey: k1.publicKey,
      validFrom: "2026-03-02T00:00:00.000Z",
    };
    const s12 = { body: rot12, signatures: [crypto.sign(rot12, k1.seed), crypto.sign(rot12, k2.seed)] };
    const s23 = { body: rot23, signatures: [crypto.sign(rot23, k2.seed), crypto.sign(rot23, k3.seed)] };
    const s21 = { body: rot21, signatures: [crypto.sign(rot21, k2.seed), crypto.sign(rot21, k1.seed)] };

    let err: unknown;
    try {
      followOrgKeyChain(crypto, orgId, k1.publicKey, [s12, s23, s21]);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OrgKeyChainError);
    expect((err as OrgKeyChainError).reason).toBe("fork");
  });
});

/** Rewrites the header of a container (keeping its chunks), optionally as non-canonical text. */
function relabel(
  file: Uint8Array,
  edit: (h: Record<string, unknown>) => Record<string, unknown>,
  text: (t: string) => string = (t) => t,
): Uint8Array {
  const { prefix, chunks } = frames(file);
  const header = parseJson(prefix.subarray(12)) as Record<string, unknown>;
  const bytes = utf8Encode(text(utf8Decode(canonicalBytes(edit(header)))));
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, bytes.length);
  return concatBytes(prefix.subarray(0, 8), length, bytes, ...chunks);
}
