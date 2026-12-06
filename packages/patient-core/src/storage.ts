import {
  AES_256_GCM,
  bytesToHex,
  type CryptoShape,
  hexToBytes,
  makeCryptoNoble,
  utf8Decode,
  utf8Encode,
} from "@glanis/domain";
import type { WalletState } from "./state";

/** Where a wallet lives. Platform adapters (secure storage, files, browser storage) implement this. */
export interface WalletStorage {
  load(): Promise<WalletState | null>;
  save(state: WalletState): Promise<void>;
}

export class MemoryStorage implements WalletStorage {
  private state: WalletState | null = null;
  async load() {
    return this.state ? (JSON.parse(JSON.stringify(this.state)) as WalletState) : null;
  }
  async save(state: WalletState) {
    this.state = JSON.parse(JSON.stringify(state)) as WalletState;
  }
}

/** AES-256-GCM under the data key (ADR-0009 §1). The SQLCipher wallet of ADR-0008 §6 replaces this file in Phase 4. */
const WALLET_FORMAT = "glanis-wallet/aes-256-gcm/v2";
/**
 * Foundation's XChaCha20-Poly1305 wallets held Ed25519 keys and records that no
 * longer verify. They are not migrated (ADR-0009 §8): a complete one is treated
 * as no wallet at all, so the app starts fresh instead of refusing to open.
 */
export const RETIRED_WALLET_FORMATS: readonly string[] = ["glanis-wallet/xchacha20poly1305/v1"];

let crypto: CryptoShape | undefined;
const backend = () => {
  crypto ??= makeCryptoNoble();
  return crypto;
};

/** A fresh 256-bit data key, to be kept in the platform keystore (ADR-0005 §3). */
export function newDataKey(): string {
  return bytesToHex(backend().randomBytes(AES_256_GCM.keyLength));
}

/** Encrypts the wallet document under the data key. The format tag is authenticated as associated data. */
export function sealWallet(state: WalletState, dataKey: string): string {
  const nonce = backend().randomBytes(AES_256_GCM.nonceLength);
  const sealed = backend().aeadEncrypt(
    hexToBytes(dataKey),
    nonce,
    utf8Encode(JSON.stringify(state)),
    utf8Encode(WALLET_FORMAT),
  );
  return JSON.stringify({ format: WALLET_FORMAT, nonce: bytesToHex(nonce), ciphertext: bytesToHex(sealed) });
}

export function openWallet(sealed: string, dataKey: string): WalletState {
  const { format, nonce, ciphertext } = JSON.parse(sealed) as { format: string; nonce: string; ciphertext: string };
  if (format !== WALLET_FORMAT) throw new Error(`Unsupported wallet format: ${format}`);
  const plaintext = backend().aeadDecrypt(
    hexToBytes(dataKey),
    hexToBytes(nonce),
    hexToBytes(ciphertext),
    utf8Encode(WALLET_FORMAT),
  );
  return JSON.parse(utf8Decode(plaintext)) as WalletState;
}

/** Wraps raw blob storage (a file, browser storage) with wallet encryption. */
export class EncryptedStorage implements WalletStorage {
  constructor(
    private readonly blobs: { read(): Promise<string | null>; write(data: string): Promise<void> },
    private readonly dataKey: () => Promise<string>,
  ) {}
  async load() {
    const blob = await this.blobs.read();
    return blob ? openWallet(blob, await this.dataKey()) : null;
  }
  async save(state: WalletState) {
    await this.blobs.write(sealWallet(state, await this.dataKey()));
  }
}

/**
 * Decides which stored wallet to open, given the primary file and the staging snapshot a save
 * writes before swapping it in (ADR-0005 §3):
 * - the first that decrypts and authenticates wins; a torn snapshot never does;
 * - a winning staging snapshot must be promoted to the primary path before the next save;
 * - nothing stored at all is a new wallet (`null`), including a first save that was cut short;
 * - a primary that exists but cannot be opened is an error: starting empty would overwrite the
 *   patient's keys and records;
 * - a complete wallet in a retired format (`RETIRED_WALLET_FORMATS`) is treated as nothing.
 */
export function resolveStoredWallet(
  primary: string | null,
  staging: string | null,
  dataKey: string,
): { state: WalletState; promoteStaging: boolean } | null {
  for (const [blob, isStaging] of [
    [primary, false],
    [staging, true],
  ] as const) {
    if (blob === null) continue;
    try {
      return { state: openWallet(blob, dataKey), promoteStaging: isStaging };
    } catch {
      // Not a complete wallet sealed under this key: try the next candidate.
    }
  }
  // Retired formats are discarded on purpose (see RETIRED_WALLET_FORMATS).
  const live = (blob: string | null) => (blob !== null && isRetiredEnvelope(blob) ? null : blob);
  // Only a snapshot cut off mid-write (not even a complete envelope) may be treated as nothing: a
  // complete wallet that won't open under this key is still the patient's wallet.
  if (live(primary) !== null || (live(staging) !== null && isCompleteEnvelope(staging as string))) {
    throw new Error("The stored wallet could not be decrypted; refusing to replace it");
  }
  return null;
}

/** A fully written wallet in a retired format. */
function isRetiredEnvelope(blob: string): boolean {
  try {
    const e = JSON.parse(blob) as { format?: unknown; ciphertext?: unknown };
    return (
      typeof e.format === "string" && RETIRED_WALLET_FORMATS.includes(e.format) && typeof e.ciphertext === "string"
    );
  } catch {
    return false;
  }
}

/** A fully written sealed wallet (whatever key it was sealed under), as opposed to a torn write. */
function isCompleteEnvelope(blob: string): boolean {
  try {
    const e = JSON.parse(blob) as { format?: unknown; nonce?: unknown; ciphertext?: unknown };
    return (
      e.format === WALLET_FORMAT &&
      typeof e.nonce === "string" &&
      /^[0-9a-f]{24}$/.test(e.nonce) &&
      typeof e.ciphertext === "string" &&
      /^[0-9a-f]+$/.test(e.ciphertext)
    );
  } catch {
    return false;
  }
}
