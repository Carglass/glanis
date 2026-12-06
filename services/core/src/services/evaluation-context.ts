import type {
  DeliveryBundle,
  GrantId,
  RecordId,
  RecordVersion,
  RestrictionId,
  VerifiedBundle,
  VerifiedEvaluationContext,
  VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { listGrants, type StoredGrant } from "../repos/consent";
import { getLink } from "../repos/patients";
import { listAttachments } from "../repos/received";

/**
 * Wraps a previously accepted and immutably stored `DeliveryBundle` as a `VerifiedBundle`
 * so held-copy evaluation needs zero signature verification or content hashing (ADR-0009 §9).
 */
export function toVerifiedHeldBundle(bundle: DeliveryBundle): VerifiedBundle {
  return {
    version: bundle.version,
    recordVerified: true,
    sourceChainVerified: true,
    labelAssertions: bundle.labelAssertions,
    restrictions: bundle.restrictions,
  };
}

/**
 * Gathers pre-verified facts for consent evaluation inside `orgTransaction` (ADR-0009 §9).
 *
 * Performs ZERO ML-DSA-87 signature verifications and ZERO content hashing:
 * - Stored grants, revocations, replacements, label assertions and restrictions were already
 *   verified on acceptance and are protected by column/row immutability triggers (ADR-0009 §8).
 * - They preserve the signer and link generation recorded on acceptance, so future patient
 *   key rotation never invalidates accepted grants or drops accepted restrictions.
 */
export const nodeVerifiedEvaluationContext = (
  organizationId: string,
  subject: string,
  now: string,
  heldBundles: readonly DeliveryBundle[],
  extraVerifiedKnownVersions: readonly RecordVersion[] = [],
): Effect.Effect<
  { readonly ctx: VerifiedEvaluationContext; readonly grants: StoredGrant[] },
  SqlError,
  SqlClient.SqlClient
> =>
  Effect.gen(function* () {
    const link = yield* getLink(organizationId, subject);
    if (!link) return yield* Effect.die(new Error("patient is not linked"));
    const grants = yield* listGrants(organizationId, subject);
    // Every verified label and restriction ever accepted for this patient, held copy or not.
    const stored = yield* listAttachments(organizationId, subject);

    const revokedGrantIds = new Set<GrantId>();
    const replacedGrantIds = new Set<GrantId>();
    for (const g of grants) {
      if (g.revocation !== null || g.status === "revoked") revokedGrantIds.add(g.grant.body.id);
      if (g.grant.body.replaces !== undefined) replacedGrantIds.add(g.grant.body.replaces);
    }

    const ctx: VerifiedEvaluationContext = {
      now,
      grantVerified: true,
      granteeLinkVerified: true,
      revokedGrantIds,
      replacedGrantIds,
      labelAssertions: [...stored.labelAssertions, ...heldBundles.flatMap((b) => b.labelAssertions)],
      restrictions: [...stored.restrictions, ...heldBundles.flatMap((b) => b.restrictions)],
      liftedRestrictionIds: new Set<RestrictionId>(),
      supersededVersionIds: new Set<VersionId>(),
      enteredInErrorVersionIds: new Set<VersionId>(),
      retractedRecordIds: new Set<RecordId>(),
      verifiedKnownVersions: [...heldBundles.map((b) => b.version), ...extraVerifiedKnownVersions],
    };

    return { ctx, grants };
  });
