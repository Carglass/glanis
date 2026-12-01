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
 * Picks the wallet from candidate blobs, in order: the first that decrypts and authenticates wins.
 * Lets platform storage recover from an interrupted save (a half-written snapshot is skipped).
 */
export function firstValidWallet(
  blobs: readonly (string | null)[],
  dataKey: string,
): { state: WalletState; index: number } | null {
  for (const [index, blob] of blobs.entries()) {
    if (blob === null) continue;
    try {
      return { state: openWallet(blob, dataKey), index };
    } catch {
      // Not a complete wallet sealed under this key: try the next candidate.
    }
  }
  return null;
}
