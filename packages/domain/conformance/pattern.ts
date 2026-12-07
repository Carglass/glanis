/** The deterministic plaintext of the container vectors: byte `i` is `(7 · i) mod 251`. */
export function backupPattern(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 7) % 251;
  return out;
}
