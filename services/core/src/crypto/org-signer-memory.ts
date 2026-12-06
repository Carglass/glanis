import {
  base64urlEncode,
  Crypto,
  type CryptoShape,
  type OrganizationId,
  type OrgKeyRotation,
  type PublicKey,
  SIGNATURE_ALGORITHM,
  type Signature,
  type Signed,
  type SigningSeed,
  signingInput,
  type Typed,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  type OrgKeyInfo,
  OrgSigner,
  OrgSignerError,
  type OrgSignerShape,
  type StagedOrgKeyRotation,
} from "./org-signer";

interface MemoryKeyEntry {
  info: OrgKeyInfo;
  seed: SigningSeed;
}

export interface OrgSignerMemoryOptions {
  /**
   * Explicitly authorizes in-memory key custody (dev/test only, ADR-0010 §1).
   * Must be `true`; `OrgSignerMemory` refuses to start in production mode.
   */
  readonly allowInMemory: boolean;
  /** Optional fixed seeds for deterministic tests, keyed by organization ID. */
  readonly initialSeeds?: Readonly<Record<string, Uint8Array>>;
}

function isProductionEnv(): boolean {
  return process.env.NODE_ENV === "production" && process.env.GLANIS_DEV !== "1" && !process.env.VITEST;
}

/**
 * Development and test `OrgSigner` tier (ADR-0010 §1).
 * Keeps 32-byte ML-DSA-87 seeds in process memory only and refuses to start outside dev/test mode.
 */
export function makeOrgSignerMemory(
  crypto: CryptoShape,
  options: OrgSignerMemoryOptions,
): Effect.Effect<OrgSignerShape, OrgSignerError> {
  if (!options.allowInMemory || isProductionEnv()) {
    return Effect.fail(
      new OrgSignerError({
        reason: "not-allowed-in-production",
        message: "OrgSignerMemory refuses to start outside development or test mode (ADR-0010 §1)",
      }),
    );
  }

  const byOrg = new Map<OrganizationId, MemoryKeyEntry[]>();
  const staged = new Map<string, MemoryKeyEntry>();

  const getEntries = (orgId: OrganizationId) => byOrg.get(orgId) ?? [];

  // Suspended: the active key is chosen when the signing Effect runs, so a revocation before then is seen.
  const getActiveEntry = (orgId: OrganizationId): Effect.Effect<MemoryKeyEntry, OrgSignerError> =>
    Effect.suspend(() => getActiveEntryNow(orgId));
  const getActiveEntryNow = (orgId: OrganizationId): Effect.Effect<MemoryKeyEntry, OrgSignerError> => {
    const entries = byOrg.get(orgId);
    if (!entries || entries.length === 0) {
      return Effect.fail(
        new OrgSignerError({ reason: "unknown-organization", message: `No signing keys for organization ${orgId}` }),
      );
    }
    const active = entries.find((e) => e.info.status === "active");
    if (!active) {
      return Effect.fail(
        new OrgSignerError({ reason: "no-active-key", message: `Organization ${orgId} has no active signing key` }),
      );
    }
    return Effect.succeed(active);
  };

  const makeEntry = (
    organizationId: OrganizationId,
    validFrom: string,
    seedBytes?: Uint8Array,
    status: OrgKeyInfo["status"] = "active",
  ): MemoryKeyEntry => {
    const pair = crypto.generateSigningKeyPair(seedBytes);
    const keyId = crypto.keyIdOf(pair.publicKey);
    return {
      seed: pair.seed,
      info: {
        keyId,
        organizationId,
        alg: SIGNATURE_ALGORITHM,
        publicKey: pair.publicKey,
        status,
        validFrom,
        retiredAt: null,
        revokedAt: null,
        custodyTier: "memory",
        backendHandle: null,
      },
    };
  };

  const signWithEntry = (entry: MemoryKeyEntry, message: Uint8Array): Signature => ({
    alg: SIGNATURE_ALGORITHM,
    keyId: entry.info.keyId,
    sig: base64urlEncode(crypto.signMessage(entry.seed, message)) as Signature["sig"],
  });

  const signer: OrgSignerShape = {
    tier: "memory",

    createKey: (organizationId, validFrom) =>
      Effect.sync(() => {
        const existing = byOrg.get(organizationId);
        if (existing?.some((e) => e.info.status === "active")) {
          return existing.find((e) => e.info.status === "active")?.info as OrgKeyInfo;
        }
        const entry = makeEntry(organizationId, validFrom, options.initialSeeds?.[organizationId]);
        byOrg.set(organizationId, [...(existing ?? []), entry]);
        return entry.info;
      }),

    signMessage: (organizationId, message) =>
      Effect.map(getActiveEntry(organizationId), (active) => signWithEntry(active, message)),

    sign: <T extends Typed>(organizationId: OrganizationId, body: T) =>
      Effect.map(
        getActiveEntry(organizationId),
        (active): Signed<T> => ({
          body,
          signatures: [signWithEntry(active, signingInput(body))],
        }),
      ),

    keys: (organizationId) => Effect.sync(() => getEntries(organizationId).map((e) => e.info)),

    rotate: (organizationId, expectedActiveKeyId, validFrom) =>
      Effect.gen(function* () {
        const active = yield* getActiveEntry(organizationId);
        if (active.info.keyId !== expectedActiveKeyId) {
          return yield* new OrgSignerError({
            reason: "active-key-mismatch",
            message: `Expected active key ${expectedActiveKeyId}, found ${active.info.keyId}`,
          });
        }
        const successor = makeEntry(organizationId, validFrom);
        const body: OrgKeyRotation = {
          type: "org-key-rotation",
          organizationId,
          newKeyId: successor.info.keyId,
          newPublicKey: successor.info.publicKey as PublicKey,
          validFrom,
        };
        const msg = signingInput(body);
        const statement: Signed<OrgKeyRotation> = {
          body,
          signatures: [signWithEntry(active, msg), signWithEntry(successor, msg)],
        };
        const stageKey = `${organizationId}:${successor.info.keyId}`;
        staged.set(stageKey, successor);

        const stagedRotation: StagedOrgKeyRotation = {
          statement,
          newKey: successor.info,
          oldKeyId: active.info.keyId,
          commit: () =>
            Effect.gen(function* () {
              const current = yield* getActiveEntry(organizationId);
              if (current.info.keyId !== expectedActiveKeyId) {
                staged.delete(stageKey);
                return yield* new OrgSignerError({
                  reason: "active-key-mismatch",
                  message: `Active key changed before rotation commit (${current.info.keyId})`,
                });
              }
              const pending = staged.get(stageKey);
              if (!pending) {
                return yield* new OrgSignerError({
                  reason: "key-not-found",
                  message: `Staged successor key ${successor.info.keyId} no longer present`,
                });
              }
              current.info = { ...current.info, status: "retired", retiredAt: validFrom };
              const entries = byOrg.get(organizationId) ?? [];
              entries.push(pending);
              byOrg.set(organizationId, entries);
              staged.delete(stageKey);
            }),
          abort: () =>
            Effect.sync(() => {
              staged.delete(stageKey);
              byOrg.set(
                organizationId,
                getEntries(organizationId).filter((e) => e.info.keyId !== successor.info.keyId),
              );
            }),
        };
        return stagedRotation;
      }),

    activate: (organizationId, keyId, at) =>
      Effect.gen(function* () {
        const entries = getEntries(organizationId);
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
        const entries = byOrg.get(organizationId);
        const target = entries?.find((e) => e.info.keyId === keyId);
        if (!target) {
          return yield* new OrgSignerError({
            reason: "key-not-found",
            message: `Key ${keyId} not found for organization ${organizationId}`,
          });
        }
        if (target.info.status === "revoked") {
          return target.info;
        }
        target.info = { ...target.info, status: "revoked", revokedAt };
        return target.info;
      }),
  };

  return Effect.succeed(signer);
}

export const OrgSignerMemoryLive = (options: OrgSignerMemoryOptions): Layer.Layer<OrgSigner, OrgSignerError, Crypto> =>
  Layer.effect(
    OrgSigner,
    Effect.flatMap(Crypto, (crypto) => makeOrgSignerMemory(crypto, options)),
  );
