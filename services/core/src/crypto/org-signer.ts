import type {
  KeyId,
  OrganizationId,
  OrgKeyRotation,
  PublicKey,
  Signature,
  SignatureAlgorithm,
  Signed,
  Typed,
} from "@glanis/domain";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";

export type OrgKeyStatus = "active" | "retired" | "revoked";
export type CustodyTier = "memory" | "sealed-file" | "kms" | "pkcs11";

export interface OrgKeyInfo {
  readonly keyId: KeyId;
  readonly organizationId: OrganizationId;
  readonly alg: SignatureAlgorithm;
  readonly publicKey: PublicKey;
  readonly status: OrgKeyStatus;
  readonly validFrom: string;
  readonly retiredAt: string | null;
  readonly revokedAt: string | null;
  readonly custodyTier: CustodyTier;
  readonly backendHandle: string | null;
}

export interface StagedOrgKeyRotation {
  readonly statement: Signed<OrgKeyRotation>;
  readonly newKey: OrgKeyInfo;
  readonly oldKeyId: KeyId;
  /** Activates the successor key and retires the previous active key after DB commit coordination. */
  readonly commit: () => Effect.Effect<void, OrgSignerError>;
  /**
   * Discards the successor key if the rotation fails before `commit`. A failed cleanup may be retried.
   * After `commit` it does nothing: the successor stays in custody, because the database may have
   * committed it, and `activate` with the database's committed active key decides which key signs.
   */
  readonly abort: () => Effect.Effect<void, OrgSignerError>;
}

export class OrgSignerError extends Data.TaggedError("OrgSignerError")<{
  readonly reason:
    | "not-allowed-in-production"
    | "unknown-organization"
    | "no-active-key"
    | "key-not-found"
    | "active-key-mismatch"
    | "already-revoked"
    | "already-exists"
    | "keyfile-corrupt"
    | "unseal-failed"
    | "io-error"
    | "backend-error"
    | "onboarding-failed";
  readonly message: string;
  readonly cause?: unknown;
}> {}

/**
 * Tiered organization signing-key custody service (ADR-0008 §3, ADR-0010 §1).
 *
 * `OrgSigner` is the only way `services/core` signs as an organization.
 * It NEVER returns private key material (seeds or expanded secret keys).
 */
export interface OrgSignerShape {
  readonly tier: CustodyTier;
  /** Provisions the initial active ML-DSA-87 key for a newly hosted organization. */
  readonly createKey: (organizationId: OrganizationId, validFrom: string) => Effect.Effect<OrgKeyInfo, OrgSignerError>;
  /** Signs a Glanis domain body (`glanis/v2/<type>\n` ‖ JCS(body)) with the organization's active key. */
  readonly sign: <T extends Typed>(organizationId: OrganizationId, body: T) => Effect.Effect<Signed<T>, OrgSignerError>;
  /** Signs raw message bytes (empty FIPS 204 context) with the organization's active key. */
  readonly signMessage: (
    organizationId: OrganizationId,
    message: Uint8Array,
  ) => Effect.Effect<Signature, OrgSignerError>;
  /** Lists public keys and metadata (active, retired, revoked) for an organization. */
  readonly keys: (organizationId: OrganizationId) => Effect.Effect<readonly OrgKeyInfo[], OrgSignerError>;
  /**
   * Stages a successor key and dual-signs the `org-key-rotation` statement with both
   * `expectedActiveKeyId` and the successor key (ADR-0010 §1).
   */
  readonly rotate: (
    organizationId: OrganizationId,
    expectedActiveKeyId: KeyId,
    validFrom: string,
  ) => Effect.Effect<StagedOrgKeyRotation, OrgSignerError>;
  /**
   * Makes a held, unrevoked key the active one and retires the key that was active. Brings custody back
   * in line with the database's committed active key, after a rotation whose transaction failed or
   * whose process stopped between the custody change and the database commit.
   */
  readonly activate: (
    organizationId: OrganizationId,
    keyId: KeyId,
    at: string,
  ) => Effect.Effect<OrgKeyInfo, OrgSignerError>;
  /** Marks a key as revoked in custody so it can never sign again. */
  readonly revoke: (
    organizationId: OrganizationId,
    keyId: KeyId,
    revokedAt: string,
  ) => Effect.Effect<OrgKeyInfo, OrgSignerError>;
}

/** Effect service tag for `OrgSigner`. */
export class OrgSigner extends Context.Service<OrgSigner, OrgSignerShape>()("glanis/OrgSigner") {}
