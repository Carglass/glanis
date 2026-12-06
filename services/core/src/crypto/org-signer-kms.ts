import {
  base64urlDecode,
  base64urlEncode,
  type CryptoShape,
  type KeyId,
  ML_DSA_87,
  type OrganizationId,
  type OrgKeyRotation,
  type PublicKey,
  SIGNATURE_ALGORITHM,
  type Signature,
  type Signed,
  signingInput,
  type Typed,
  utf8Encode,
  verifySignedBytes,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import { type OrgKeyInfo, OrgSignerError, type OrgSignerShape, type StagedOrgKeyRotation } from "./org-signer";

/**
 * Hospital-tier non-exportable KMS / PKCS#11 HSM backend interface (ADR-0010 §1).
 *
 * Implementations MUST sign pure ML-DSA-87 (FIPS 204) with an empty context string
 * and pass `verifyExternalSignerOnboarding` before deployment.
 */
export interface ExternalSignerBackend {
  readonly tier: "kms" | "pkcs11";
  /** Creates a non-exportable ML-DSA-87 key and returns its opaque handle (ARN / PKCS#11 URI) + raw 2592B public key. */
  readonly createKey: (
    organizationId: OrganizationId,
  ) => Effect.Effect<{ readonly handle: string; readonly publicKey: Uint8Array }, OrgSignerError>;
  /** Signs `message` with pure ML-DSA-87, empty context string, returning the 4627-byte raw signature. */
  readonly signRaw: (handle: string, message: Uint8Array) => Effect.Effect<Uint8Array, OrgSignerError>;
  /** Returns the raw 2592-byte ML-DSA-87 public key for `handle`. */
  readonly getPublicKey: (handle: string) => Effect.Effect<Uint8Array, OrgSignerError>;
  /** Optional: disables or schedules deletion of a revoked key in the KMS/HSM. */
  readonly disableKey?: (handle: string) => Effect.Effect<void, OrgSignerError>;
}

/**
 * Onboarding conformance gate for KMS and PKCS#11 backends (ADR-0010 §1).
 *
 * Signs a fixed probe message through `backend` and verifies it with `CryptoNodeLive`
 * (pure ML-DSA-87, empty context, exact lengths, and tamper rejection). A backend that
 * fails this check MUST NOT be used.
 */
export function verifyExternalSignerOnboarding(
  backend: ExternalSignerBackend,
  crypto: CryptoShape,
  existingHandle?: string,
): Effect.Effect<{ readonly keyId: KeyId; readonly handle: string }, OrgSignerError> {
  return Effect.gen(function* () {
    const created = existingHandle
      ? { handle: existingHandle, publicKey: yield* backend.getPublicKey(existingHandle) }
      : yield* backend.createKey("org-onboarding-probe" as OrganizationId);

    if (created.publicKey.length !== ML_DSA_87.publicKeyLength) {
      return yield* new OrgSignerError({
        reason: "onboarding-failed",
        message: `Backend returned ${created.publicKey.length}-byte public key; ML-DSA-87 requires ${ML_DSA_87.publicKeyLength} bytes`,
      });
    }

    const probeMessage = utf8Encode('glanis/v2/onboarding-probe\n{"probe":"cnsa-2.0-ml-dsa-87-empty-ctx"}');
    const sig = yield* backend.signRaw(created.handle, probeMessage);
    if (sig.length !== ML_DSA_87.signatureLength) {
      return yield* new OrgSignerError({
        reason: "onboarding-failed",
        message: `Backend returned ${sig.length}-byte signature; ML-DSA-87 requires ${ML_DSA_87.signatureLength} bytes`,
      });
    }

    if (!crypto.verifyMessage(created.publicKey, probeMessage, sig)) {
      return yield* new OrgSignerError({
        reason: "onboarding-failed",
        message: "Backend ML-DSA-87 signature failed verification under CryptoNodeLive (empty context required)",
      });
    }

    // Tampered message must fail verification.
    const tampered = probeMessage.slice();
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0x01;
    if (crypto.verifyMessage(created.publicKey, tampered, sig)) {
      return yield* new OrgSignerError({
        reason: "onboarding-failed",
        message: "Verification accepted a tampered message",
      });
    }

    return { keyId: crypto.keyIdOf(created.publicKey), handle: created.handle };
  });
}

interface ExternalKeyEntry {
  info: OrgKeyInfo;
  handle: string;
}

/**
 * Wraps an `ExternalSignerBackend` (KMS / PKCS#11 HSM) as an `OrgSigner` service.
 * Initial key metadata (with opaque `backendHandle`s) can be hydrated from PostgreSQL `organization_keys`.
 */
export function makeExternalOrgSigner(
  backend: ExternalSignerBackend,
  crypto: CryptoShape,
  initialKeys: readonly OrgKeyInfo[] = [],
): OrgSignerShape {
  const byOrg = new Map<OrganizationId, ExternalKeyEntry[]>();
  for (const info of initialKeys) {
    if (!info.backendHandle) continue;
    const list = byOrg.get(info.organizationId) ?? [];
    list.push({ info, handle: info.backendHandle });
    byOrg.set(info.organizationId, list);
  }

  // Suspended: the active key is chosen when the signing Effect runs, so a revocation before then is seen.
  const getActive = (orgId: OrganizationId): Effect.Effect<ExternalKeyEntry, OrgSignerError> =>
    Effect.suspend(() => getActiveNow(orgId));
  const getActiveNow = (orgId: OrganizationId): Effect.Effect<ExternalKeyEntry, OrgSignerError> => {
    const entries = byOrg.get(orgId);
    if (!entries || entries.length === 0) {
      return Effect.fail(
        new OrgSignerError({ reason: "unknown-organization", message: `No ${backend.tier} keys for ${orgId}` }),
      );
    }
    const active = entries.find((e) => e.info.status === "active");
    if (!active) {
      return Effect.fail(
        new OrgSignerError({
          reason: "no-active-key",
          message: `Organization ${orgId} has no active ${backend.tier} key`,
        }),
      );
    }
    return Effect.succeed(active);
  };

  const signWithEntry = (entry: ExternalKeyEntry, message: Uint8Array): Effect.Effect<Signature, OrgSignerError> =>
    Effect.gen(function* () {
      const rawSig = yield* backend.signRaw(entry.handle, message);
      if (rawSig.length !== ML_DSA_87.signatureLength) {
        return yield* new OrgSignerError({
          reason: "backend-error",
          message: `External signer returned invalid signature length ${rawSig.length}`,
        });
      }
      // Sanity-check key matches public key bytes (no silent misconfiguration).
      if (base64urlDecode(entry.info.publicKey).length !== ML_DSA_87.publicKeyLength) {
        return yield* new OrgSignerError({ reason: "backend-error", message: "Stored public key length mismatch" });
      }
      const signature: Signature = {
        alg: SIGNATURE_ALGORITHM,
        keyId: entry.info.keyId,
        sig: base64urlEncode(rawSig) as Signature["sig"],
      };
      // A backend handle bound to a different key would sign under the wrong key ID: verify before returning.
      if (!verifySignedBytes(crypto, message, [signature], entry.info.publicKey)) {
        return yield* new OrgSignerError({
          reason: "backend-error",
          message: `External signer's signature does not verify under key ${entry.info.keyId}`,
        });
      }
      return signature;
    });

  return {
    tier: backend.tier,

    createKey: (organizationId, validFrom) =>
      Effect.gen(function* () {
        const existing = byOrg.get(organizationId)?.find((e) => e.info.status === "active");
        if (existing) return existing.info;
        const { handle, publicKey: rawPub } = yield* backend.createKey(organizationId);
        if (rawPub.length !== ML_DSA_87.publicKeyLength) {
          return yield* new OrgSignerError({
            reason: "backend-error",
            message: `External signer returned invalid public key length ${rawPub.length}`,
          });
        }
        const publicKey = base64urlEncode(rawPub) as PublicKey;
        const info: OrgKeyInfo = {
          keyId: crypto.keyIdOf(rawPub),
          organizationId,
          alg: SIGNATURE_ALGORITHM,
          publicKey,
          status: "active",
          validFrom,
          retiredAt: null,
          revokedAt: null,
          custodyTier: backend.tier,
          backendHandle: handle,
        };
        const list = byOrg.get(organizationId) ?? [];
        list.push({ info, handle });
        byOrg.set(organizationId, list);
        return info;
      }),

    signMessage: (organizationId, message) =>
      Effect.flatMap(getActive(organizationId), (active) => signWithEntry(active, message)),

    sign: <T extends Typed>(organizationId: OrganizationId, body: T) =>
      Effect.flatMap(getActive(organizationId), (active) =>
        Effect.map(
          signWithEntry(active, signingInput(body)),
          (sig): Signed<T> => ({
            body,
            signatures: [sig],
          }),
        ),
      ),

    keys: (organizationId) => Effect.sync(() => (byOrg.get(organizationId) ?? []).map((e) => e.info)),

    rotate: (organizationId, expectedActiveKeyId, validFrom) =>
      Effect.gen(function* () {
        const active = yield* getActive(organizationId);
        if (active.info.keyId !== expectedActiveKeyId) {
          return yield* new OrgSignerError({
            reason: "active-key-mismatch",
            message: `Expected active key ${expectedActiveKeyId}, found ${active.info.keyId}`,
          });
        }
        const { handle, publicKey: rawPub } = yield* backend.createKey(organizationId);
        const publicKey = base64urlEncode(rawPub) as PublicKey;
        const newKeyId = crypto.keyIdOf(rawPub);
        const successor: ExternalKeyEntry = {
          handle,
          info: {
            keyId: newKeyId,
            organizationId,
            alg: SIGNATURE_ALGORITHM,
            publicKey,
            status: "active",
            validFrom,
            retiredAt: null,
            revokedAt: null,
            custodyTier: backend.tier,
            backendHandle: handle,
          },
        };
        const body: OrgKeyRotation = {
          type: "org-key-rotation",
          organizationId,
          newKeyId,
          newPublicKey: publicKey,
          validFrom,
        };
        const msg = signingInput(body);
        // Until the staged rotation is returned, nobody else can release the provisioned successor.
        const disableSuccessor = backend.disableKey ? backend.disableKey(handle) : Effect.void;
        const [oldSig, newSig] = yield* Effect.all([signWithEntry(active, msg), signWithEntry(successor, msg)]).pipe(
          Effect.onError(() => disableSuccessor.pipe(Effect.catch(() => Effect.void))),
        );
        const statement: Signed<OrgKeyRotation> = { body, signatures: [oldSig, newSig] };
        let state: "staged" | "committed" | "aborting" | "aborted" = "staged";

        const staged: StagedOrgKeyRotation = {
          statement,
          newKey: successor.info,
          oldKeyId: active.info.keyId,
          commit: () =>
            Effect.gen(function* () {
              // A stale callback (after abort, or a second commit) never changes custody.
              if (state !== "staged") {
                return yield* new OrgSignerError({
                  reason: "key-not-found",
                  message: `Rotation to ${newKeyId} is no longer staged`,
                });
              }
              const current = yield* getActive(organizationId);
              if (current.info.keyId !== expectedActiveKeyId) {
                return yield* new OrgSignerError({
                  reason: "active-key-mismatch",
                  message: `Active key changed before rotation commit (${current.info.keyId})`,
                });
              }
              current.info = { ...current.info, status: "retired", retiredAt: validFrom };
              const list = byOrg.get(organizationId) ?? [];
              list.push(successor);
              byOrg.set(organizationId, list);
              state = "committed";
            }),
          abort: () =>
            Effect.gen(function* () {
              // Once abort starts, commit is refused; a failed external cleanup is retried by the next abort.
              if (state === "committed" || state === "aborted") return;
              state = "aborting";
              byOrg.set(
                organizationId,
                (byOrg.get(organizationId) ?? []).filter((e) => e.info.keyId !== successor.info.keyId),
              );
              yield* disableSuccessor;
              state = "aborted";
            }),
        };
        return staged;
      }),

    activate: (organizationId, keyId, at) =>
      Effect.gen(function* () {
        const entries = byOrg.get(organizationId) ?? [];
        const target = entries.find((e) => e.info.keyId === keyId);
        if (!target || target.info.status === "revoked") {
          return yield* new OrgSignerError({
            reason: "key-not-found",
            message: `No unrevoked key ${keyId} held for organization ${organizationId}`,
          });
        }
        for (const e of entries) {
          if (e === target) e.info = { ...e.info, status: "active", retiredAt: null };
          else if (e.info.status === "active") e.info = { ...e.info, status: "retired", retiredAt: at };
        }
        return target.info;
      }),

    revoke: (organizationId, keyId, revokedAt) =>
      Effect.gen(function* () {
        const target = (byOrg.get(organizationId) ?? []).find((e) => e.info.keyId === keyId);
        if (!target) {
          return yield* new OrgSignerError({
            reason: "key-not-found",
            message: `Key ${keyId} not found for organization ${organizationId}`,
          });
        }
        if (target.info.status === "revoked") return target.info;
        if (backend.disableKey) yield* backend.disableKey(target.handle);
        target.info = { ...target.info, status: "revoked", revokedAt };
        return target.info;
      }),
  };
}
