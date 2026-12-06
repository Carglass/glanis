/**
 * Organization keyfile recovery (ADR-0010 §1, docs/deployment.md §4):
 *
 *   node dist/recover-keyfile.mjs --check <keyfile> <recovery-secret-file>
 *     Checks a backup without changing it: R_op opens its envelope and the KEK opens every unrevoked key.
 *
 *   node dist/recover-keyfile.mjs <keyfile> <recovery-secret-file> <kek-out>
 *     On a replacement host: writes the 32-byte KEK to <kek-out> (mode 0600, never overwritten) and rewrites
 *     the keyfile for external-KEK protection. Seal <kek-out> to the new host (systemd-creds) and delete it,
 *     then start the node with GLANIS_KEK_FILE. <kek-out> appears whole or not at all (written to
 *     <kek-out>.partial, synced, then linked into place), and it is durable before the keyfile is rewritten.
 *     A re-run after an interruption is safe: an existing <kek-out> is kept if it holds this same KEK, and
 *     refused otherwise.
 */

import { timingSafeEqual } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { base64urlDecode } from "@glanis/domain";
import { coreCrypto } from "./crypto/node";
import { checkKeyfileRecovery, recoverKeyfileOnReplacementHost } from "./crypto/org-signer-sealed-file";

function fsyncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Puts `kek` at `out` atomically and durably, or accepts an `out` that already holds the same KEK. */
function persistKekOutput(out: string, kek: Uint8Array): void {
  const partial = `${out}.partial`;
  rmSync(partial, { force: true }); // left by an interrupted run
  const fd = openSync(partial, "wx", 0o600);
  try {
    for (let off = 0; off < kek.length; ) off += writeSync(fd, kek, off, kek.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(partial, out); // fails rather than replace an existing file
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const existing = readFileSync(out);
    if (existing.length !== kek.length || !timingSafeEqual(existing, kek)) {
      throw new Error(`${out} already exists and does not hold this keyfile's KEK`);
    }
    fsyncPath(out);
  } finally {
    rmSync(partial, { force: true });
  }
  fsyncPath(dirname(out));
}

const args = process.argv.slice(2);
const check = args[0] === "--check";
const [keyfile, secretFile, kekOut] = check ? args.slice(1) : args;
if (!keyfile || !secretFile || (!check && !kekOut)) {
  console.error(
    "usage: node dist/recover-keyfile.mjs --check <keyfile> <recovery-secret-file>\n" +
      "       node dist/recover-keyfile.mjs <keyfile> <recovery-secret-file> <kek-out>",
  );
  process.exit(2);
}
try {
  const raw = readFileSync(secretFile);
  const secret = raw.length === 32 ? new Uint8Array(raw) : base64urlDecode(raw.toString("utf8").trim());
  if (check) {
    checkKeyfileRecovery(coreCrypto, keyfile, secret);
    console.log(`${keyfile}: the recovery secret opens its envelope and every key that is not revoked.`);
  } else {
    recoverKeyfileOnReplacementHost(coreCrypto, keyfile, secret, (kek) => persistKekOutput(kekOut as string, kek));
    console.log(`Recovered the KEK into ${kekOut}; ${keyfile} now expects GLANIS_KEK_FILE.`);
  }
  secret.fill(0);
} catch (e) {
  console.error(`Recovery failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
