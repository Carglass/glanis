import type {
  GrantId,
  RecordId,
  RecordVersionHeader,
  RestrictionId,
  VerifiedBundle,
  VerifiedEvaluationContext,
  VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { listGrants, type StoredGrant } from "../repos/consent";
import { hasLink } from "../repos/patients";
import { listAttachmentBodies, type ReceivedHeader, type VerifiedAttachmentBodies } from "../repos/received";

/**
 * Wraps a lightweight `ReceivedHeader` (without content, sourceLink, binding, or signatures)
 * as a `VerifiedBundle`; its labels and restrictions come from `ctx` (loaded once per patient).
 */
export function toVerifiedHeldHeader(headerBody: RecordVersionHeader): VerifiedBundle {
  return {
    version: { header: { body: headerBody } },
    recordVerified: true,
    sourceChainVerified: true,
    labelAssertions: [],
    restrictions: [],
  };
}

export interface EvaluationPreload {
  /** Skip `hasLink` check when caller already verified the patient's link inside this transaction. */
  readonly linkVerified?: boolean;
  /** Reuse already-loaded grants instead of querying `grants` a second time. */
  readonly grants?: StoredGrant[];
  /** Reuse already-loaded attachment bodies instead of querying `received_attachments` again. */
  readonly attachments?: VerifiedAttachmentBodies;
}

/**
 * Gathers pre-verified facts for consent evaluation inside `orgTransaction`.
 *
 * Performs ZERO ML-DSA-87 signature verifications and ZERO content hashing, and accepts
 * lightweight `ReceivedHeader` rows plus optional pre-loaded `grants`/`attachments` so
 * callers never query the same patient tables multiple times in one transaction.
 */
export const nodeVerifiedEvaluationContext = (
  organizationId: string,
  subject: string,
  now: string,
  heldHeaders: readonly Pick<ReceivedHeader, "headerBody">[],
  extraVerifiedKnownVersions: readonly { readonly header: { readonly body: RecordVersionHeader } }[] = [],
  preload: EvaluationPreload = {},
): Effect.Effect<
  {
    readonly ctx: VerifiedEvaluationContext;
    readonly grants: StoredGrant[];
    readonly attachments: VerifiedAttachmentBodies;
  },
  SqlError,
  SqlClient.SqlClient
> =>
  Effect.gen(function* () {
    if (!preload.linkVerified && !(yield* hasLink(organizationId, subject))) {
      return yield* Effect.die(new Error("patient is not linked"));
    }
    const grants = preload.grants ?? (yield* listGrants(organizationId, subject));
    // Every verified label and restriction ever accepted for this patient, held copy or not.
    const attachments = preload.attachments ?? (yield* listAttachmentBodies(organizationId, subject));

    const revokedGrantIds = new Set<GrantId>();
    const replacedGrantIds = new Set<GrantId>();
    for (const g of grants) {
      if (g.revocation !== null || g.status === "revoked") revokedGrantIds.add(g.grant.body.id);
      if (g.grant.body.replaces !== undefined) replacedGrantIds.add(g.grant.body.replaces);
    }

    const knownVersions: { readonly header: { readonly body: RecordVersionHeader } }[] = [
      ...heldHeaders.map((h) => ({ header: { body: h.headerBody } })),
      ...extraVerifiedKnownVersions,
    ];

    const ctx: VerifiedEvaluationContext = {
      now,
      grantVerified: true,
      granteeLinkVerified: true,
      revokedGrantIds,
      replacedGrantIds,
      labelAssertions: attachments.labelAssertions,
      restrictions: attachments.restrictions,
      liftedRestrictionIds: new Set<RestrictionId>(),
      supersededVersionIds: new Set<VersionId>(),
      enteredInErrorVersionIds: new Set<VersionId>(),
      retractedRecordIds: new Set<RecordId>(),
      verifiedKnownVersions: knownVersions,
    };

    return { ctx, grants, attachments };
  });
