import type { BackupVectors } from "./backup-runner";
import aes256Gcm from "./vectors/aes-256-gcm.json";
import audit from "./vectors/audit-chain.json";
import backup from "./vectors/backup.json";
import base64url from "./vectors/base64url.json";
import evaluation from "./vectors/evaluation.json";
import hkdf from "./vectors/hkdf-sha-384.json";
import jcs from "./vectors/jcs.json";
import keyId from "./vectors/key-id.json";
import mlDsa87 from "./vectors/ml-dsa-87.json";
import mlKem1024 from "./vectors/ml-kem-1024.json";
import sha384 from "./vectors/sha-384.json";

/**
 * Shape of the committed vector files (ADR-0009 §7). Bytes are lowercase hex
 * unless a field is a wire value (keys, key IDs, signatures, hashes), which is
 * base64url without padding, exactly as it appears on the wire.
 */
export interface ConformanceVectors {
  jcs: {
    /** `input`: UTF-8 bytes of a JSON text. `canonical`: the JCS bytes. */
    valid: { name: string; input: string; canonical: string }[];
    /** `error`: the stable failure code (`CanonicalizationFailure`). */
    invalid: { name: string; input: string; error: string }[];
  };
  base64url: {
    valid: { name: string; bytes: string; text: string }[];
    invalid: { name: string; text: string; error: string }[];
  };
  sha384: { name: string; input: string; digest: string }[];
  hkdf: { name: string; ikm: string; salt: string; info: string; length: number; okm: string }[];
  keyId: { name: string; alg: string; publicKey: string; keyId: string }[];
  mlDsa87: {
    keygen: { name: string; seed: string; publicKey: string }[];
    signingInput: { name: string; body: unknown; message: string }[];
    /** Raw ML-DSA-87 verification with an empty context string. */
    verify: { name: string; publicKey: string; message: string; sig: string; valid: boolean }[];
    /** Full verification rules over a signed object (ADR-0009 §3). */
    signed: { name: string; publicKey: string; signed: unknown; valid: boolean }[];
  };
  mlKem1024: {
    keygen: { name: string; seed: string; publicKey: string }[];
    decapsulate: { name: string; seed: string; ciphertext: string; sharedSecret: string }[];
  };
  aes256Gcm: {
    valid: { name: string; key: string; nonce: string; aad: string; plaintext: string; sealed: string }[];
    invalid: { name: string; key: string; nonce: string; aad: string; sealed: string }[];
  };
  audit: {
    name: string;
    organizationId: string;
    inputs: unknown[];
    expected: { seq: number; prevHash: string; hash: string; preimage: string }[];
  }[];
  backup: BackupVectors;
  evaluation: {
    organizationKeys: Record<string, string>;
    objects: Record<string, unknown>;
    grantCases: {
      name: string;
      mode: string;
      grant: string;
      bundle: EvaluationBundleRef;
      context: Record<string, unknown>;
      expected: { covered: boolean; reasons: string[] };
    }[];
    canReadCases: {
      name: string;
      reader: { organizationId: string; clinicianId: string };
      careTeam: string[];
      grant: string;
      bundle: EvaluationBundleRef;
      context: Record<string, unknown>;
      expected: boolean;
    }[];
  };
}

export interface EvaluationBundleRef {
  version: string;
  sourceLink: string;
  binding: string;
  labelAssertions: string[];
  restrictions: string[];
}

export const vectors: ConformanceVectors = {
  jcs,
  base64url,
  sha384,
  hkdf,
  keyId,
  mlDsa87,
  mlKem1024,
  aes256Gcm,
  audit,
  evaluation,
  backup: backup as BackupVectors,
};
