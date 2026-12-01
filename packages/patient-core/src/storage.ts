import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { bytesToHex, hexToBytes, randomBytes, utf8ToBytes } from "@noble/hashes/utils.js";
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

const WALLET_FORMAT = "glanis-wallet/xchacha20poly1305/v1";

/** A fresh 256-bit data key, to be kept in the platform keystore (ADR-0005 §3). */
export function newDataKey(): string {
  return bytesToHex(randomBytes(32));
}

/** Encrypts the wallet document under the data key. The format tag is authenticated as associated data. */
export function sealWallet(state: WalletState, dataKey: string): string {
  const nonce = randomBytes(24);
  const cipher = xchacha20poly1305(hexToBytes(dataKey), nonce, utf8ToBytes(WALLET_FORMAT));
  const ciphertext = cipher.encrypt(utf8ToBytes(JSON.stringify(state)));
  return JSON.stringify({ format: WALLET_FORMAT, nonce: bytesToHex(nonce), ciphertext: bytesToHex(ciphertext) });
}

export function openWallet(sealed: string, dataKey: string): WalletState {
  const { format, nonce, ciphertext } = JSON.parse(sealed) as { format: string; nonce: string; ciphertext: string };
  if (format !== WALLET_FORMAT) throw new Error(`Unsupported wallet format: ${format}`);
  const cipher = xchacha20poly1305(hexToBytes(dataKey), hexToBytes(nonce), utf8ToBytes(WALLET_FORMAT));
  return JSON.parse(new TextDecoder().decode(cipher.decrypt(hexToBytes(ciphertext)))) as WalletState;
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
 *   patient's keys and records.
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
  // Only a snapshot cut off mid-write (not even a complete envelope) may be treated as nothing: a
  // complete wallet that won't open under this key is still the patient's wallet.
  if (primary !== null || (staging !== null && isCompleteEnvelope(staging))) {
    throw new Error("The stored wallet could not be decrypted; refusing to replace it");
  }
  return null;
}

/** A fully written sealed wallet (whatever key it was sealed under), as opposed to a torn write. */
function isCompleteEnvelope(blob: string): boolean {
  try {
    const e = JSON.parse(blob) as { format?: unknown; nonce?: unknown; ciphertext?: unknown };
    return (
      e.format === WALLET_FORMAT &&
      typeof e.nonce === "string" &&
      /^[0-9a-f]{48}$/.test(e.nonce) &&
      typeof e.ciphertext === "string" &&
      /^[0-9a-f]+$/.test(e.ciphertext)
    );
  } catch {
    return false;
  }
}
