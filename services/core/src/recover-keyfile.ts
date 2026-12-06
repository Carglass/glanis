/**
 * Replacement-host recovery of an organization keyfile (ADR-0010 §1, docs/deployment.md §4):
 *
 *   node dist/recover-keyfile.mjs <keyfile> <recovery-secret-file> <kek-out>
 *
 * Opens the keyfile's recovery envelope with the operator recovery secret `R_op`, writes the 32-byte KEK
 * to `<kek-out>` (mode 0600, never overwritten), and rewrites the keyfile for external-KEK protection.
 * Seal `<kek-out>` to the new host (systemd-creds) and delete it, then start the node with GLANIS_KEK_FILE.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { base64urlDecode } from "@glanis/domain";
import { coreCrypto } from "./crypto/node";
import { recoverKeyfileOnReplacementHost } from "./crypto/org-signer-sealed-file";

const [keyfile, secretFile, kekOut] = process.argv.slice(2);
if (!keyfile || !secretFile || !kekOut) {
  console.error("usage: node dist/recover-keyfile.mjs <keyfile> <recovery-secret-file> <kek-out>");
  process.exit(2);
}
try {
  const raw = readFileSync(secretFile);
  const secret = raw.length === 32 ? new Uint8Array(raw) : base64urlDecode(raw.toString("utf8").trim());
  recoverKeyfileOnReplacementHost(coreCrypto, keyfile, secret, (kek) =>
    writeFileSync(kekOut, kek, { mode: 0o600, flag: "wx" }),
  );
  secret.fill(0);
  console.log(`Recovered the KEK into ${kekOut}; ${keyfile} now expects GLANIS_KEK_FILE.`);
} catch (e) {
  console.error(`Recovery failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
