/**
 * The Hermes command-line VM has no `crypto` global, and the conformance run
 * needs random bytes for its sign-then-verify and encapsulate-then-decapsulate
 * round trips. This fills the gap with a fixed xorshift stream: fine for a
 * test that checks arithmetic, never for keys. The app itself gets
 * `crypto.getRandomValues` from the platform (ADR-0008 §4).
 *
 * It is its own module so that it runs before anything that draws randomness.
 */
interface RandomSource {
  getRandomValues<T extends ArrayBufferView>(array: T): T;
}

const g = globalThis as { crypto?: RandomSource };
if (g.crypto === undefined) {
  let state = 0x9e3779b9;
  g.crypto = {
    getRandomValues<T extends ArrayBufferView>(array: T): T {
      const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      for (let i = 0; i < bytes.length; i++) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        bytes[i] = state & 0xff;
      }
      return array;
    },
  };
}
