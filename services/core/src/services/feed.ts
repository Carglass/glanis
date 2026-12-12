import type { FeedEntry, Unauthorized } from "@glanis/api-contract";
import type { AuditCheckpoint, Crypto, Signed } from "@glanis/domain";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { OrgSigner, OrgSignerError } from "../crypto/org-signer";
import { unauthorized } from "../errors";
import { etagMatches, feedCheckpointEtag } from "../http/etag";
import { appendAudit, auditHead } from "../repos/audit";
import { feedHeadSeq, readFeed } from "../repos/feed";
import { getLink, isValidDeviceTokenHash } from "../repos/patients";
import { CurrentDeviceTokenHash, type DevicePrincipal, nowIso, orgRead, orgTransaction } from "./context";
import { signAsOrganization } from "./org-keys";

export type PullFeedResult =
  | { readonly notModified: true; readonly etag: string }
  | {
      readonly notModified: false;
      readonly entries: FeedEntry[];
      readonly checkpoint: Signed<AuditCheckpoint>;
      readonly etag: string;
    };

/**
 * A device pulls its feed from a cursor.
 *
 * When the caller presents `If-None-Match` matching the organization's current audit head and no
 * feed entries exist past `after`, a read-only fast path answers `notModified` without taking an
 * organization write lock, appending an empty-poll audit row, or computing a fresh ML-DSA-87
 * checkpoint signature. Device revocation is still enforced on every check.
 *
 * Otherwise, under the organization lock (serializing the checkpoint timestamp against grant
 * applications), entries are read, the pull is audited, and a fresh signed checkpoint is
 * returned.
 */
export const pullFeed = (
  device: DevicePrincipal,
  after: number,
  ifNoneMatch?: string,
): Effect.Effect<PullFeedResult, Unauthorized | SqlError | OrgSignerError, SqlClient.SqlClient | Crypto | OrgSigner> =>
  Effect.gen(function* () {
    if (ifNoneMatch) {
      const fast = yield* orgRead(
        device.organizationId,
        Effect.gen(function* () {
          const tokenHash = yield* CurrentDeviceTokenHash;
          const link = yield* getLink(device.organizationId, device.subject);
          if (!link || link.deviceRevokedAt !== null) return yield* unauthorized("Device credential has been revoked");
          if (tokenHash !== undefined && !isValidDeviceTokenHash(link, tokenHash)) {
            return yield* unauthorized("Device credential is no longer valid");
          }
          const latestSeq = yield* feedHeadSeq(device.organizationId, device.subject);
          if (latestSeq > after) return null;
          const head = yield* auditHead(device.organizationId);
          const etag = feedCheckpointEtag(head.seq, head.head);
          return etagMatches(ifNoneMatch, etag) ? ({ notModified: true, etag } as const) : null;
        }),
      );
      if (fast) return fast;
    }

    return yield* orgTransaction(
      device.organizationId,
      Effect.gen(function* () {
        // The credential may have been revoked or replaced since authentication: re-check it under the lock.
        const tokenHash = yield* CurrentDeviceTokenHash;
        const link = yield* getLink(device.organizationId, device.subject, { lock: "share" });
        if (!link || link.deviceRevokedAt !== null) return yield* unauthorized("Device credential has been revoked");
        if (tokenHash !== undefined && !isValidDeviceTokenHash(link, tokenHash)) {
          return yield* unauthorized("Device credential is no longer valid");
        }
        // Read under the organization lock: the checkpoint time orders against every grant application.
        const at = yield* nowIso;
        const entries = yield* readFeed(device.organizationId, device.subject, after);
        yield* appendAudit(device.organizationId, {
          type: "feed-pulled",
          at,
          actor: { kind: "patient", id: device.subject },
          subject: device.subject,
          details: { after, count: entries.length },
        });
        const head = yield* auditHead(device.organizationId);
        const checkpoint = yield* signAsOrganization<AuditCheckpoint>(device.organizationId, {
          type: "audit-checkpoint",
          organizationId: device.organizationId,
          seq: head.seq,
          head: head.head,
          at,
        });
        return {
          notModified: false as const,
          entries,
          checkpoint,
          etag: feedCheckpointEtag(head.seq, head.head),
        };
      }),
    );
  });
