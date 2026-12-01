import type { DeliveryBundle, EvaluationContext, RecordVersion } from "@glanis/domain";
import type { Queryable } from "../db/database";
import { listGrants, type StoredGrant } from "../repos/consent";
import { organizationKeys } from "../repos/organizations";
import { getLink } from "../repos/patients";

/**
 * Gathers what `grantCovers` needs on the node for one patient at one
 * organization (ADR-0003 §5): the key directory, the grantee link, every
 * revocation and replacement on file, and the assertions carried by the bundles.
 */
export async function nodeEvaluationContext(
  q: Queryable,
  organizationId: string,
  subject: string,
  now: string,
  bundles: readonly DeliveryBundle[],
): Promise<{ ctx: EvaluationContext; grants: StoredGrant[] }> {
  // Sequential: `q` may be a transaction client, which runs one query at a time.
  const keys = await organizationKeys(q);
  const link = await getLink(q, organizationId, subject);
  const grants = await listGrants(q, organizationId, subject);
  if (!link) throw new Error("patient is not linked");
  const knownVersions: RecordVersion[] = bundles.map((b) => b.version);
  const ctx: EvaluationContext = {
    now,
    organizationKeys: keys,
    granteeLink: link.linkStatement,
    revocations: grants.flatMap((g) => (g.revocation ? [g.revocation] : [])),
    replacements: grants.map((g) => g.grant).filter((g) => g.body.replaces !== undefined),
    labelAssertions: bundles.flatMap((b) => b.labelAssertions),
    restrictions: bundles.flatMap((b) => b.restrictions),
    restrictionLifts: [],
    supersessions: [],
    statusAssertions: [],
    retractedRecordIds: new Set(),
    knownVersions,
  };
  return { ctx, grants };
}
