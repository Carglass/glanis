/**
 * Organization keyfile recovery (ADR-0010 §1, docs/deployment.md §4):
 *
 *   node dist/recover-keyfile.mjs --check <keyfile> <recovery-secret-file>
 *     Checks a backup without changing it: R_op opens its envelope and the KEK opens every unrevoked key.
 *
 *   node dist/recover-keyfile.mjs <keyfile> <recovery-secret-file> <kek-out>
 *     On a replacement host: writes the 32-byte KEK to <kek-out> (mode 0600, never overwritten) and rewrites
 *     the keyfile for external-KEK protection. Seal <kek-out> to the new host (systemd-creds) and delete it,
 *     then start the node with GLANIS_KEK_FILE. A re-run after an interruption is safe: an existing
 *     <kek-out> is kept if it holds this same KEK, and refused otherwise.
 */

import { timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { base64urlDecode } from "@glanis/domain";
import { coreCrypto } from "./crypto/node";
import { checkKeyfileRecovery, recoverKeyfileOnReplacementHost } from "./crypto/org-signer-sealed-file";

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
    recoverKeyfileOnReplacementHost(coreCrypto, keyfile, secret, (kek) => {
      try {
        writeFileSync(kekOut as string, kek, { mode: 0o600, flag: "wx" });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const existing = readFileSync(kekOut as string);
        if (existing.length !== kek.length || !timingSafeEqual(existing, kek)) {
          throw new Error(`${kekOut} already exists and does not hold this keyfile's KEK`);
        }
      }
    });
    console.log(`Recovered the KEK into ${kekOut}; ${keyfile} now expects GLANIS_KEK_FILE.`);
  }
  secret.fill(0);
} catch (e) {
  console.error(`Recovery failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
