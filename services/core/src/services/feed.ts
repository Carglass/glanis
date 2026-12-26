import type { FeedEntry, Unauthorized } from "@glanis/api-contract";
import type { AuditCheckpoint, Crypto, Signed } from "@glanis/domain";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { OrgSigner, OrgSignerError } from "../crypto/org-signer";
import { unauthorized } from "../errors";
import { feedCheckpointEtag, parseFeedCheckpointEtag } from "../http/etag";
import { appendAudit } from "../repos/audit";
import { getFeedPollState, readFeed } from "../repos/feed";
import { getLinkAuth, isValidDeviceTokenHash } from "../repos/patients";
import { CurrentDeviceTokenHash, type DevicePrincipal, nowIso, orgRead, orgTransaction } from "./context";
import { signAsOrganization } from "./org-keys";
import { releaseDueResults } from "./result-release";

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
 * When the caller presents the tag of a checkpoint it holds and no feed entries exist past `after`, a
 * single-query read-only fast path answers `notModified` without taking an organization write lock,
 * appending an empty-poll audit row, or computing a fresh ML-DSA-87 checkpoint signature. The rest of
 * the clinic may have moved the audit head since: the tag only has to name an event in this
 * organization's log (a rewritten or restored log forces a full pull) and the key that is still active
 * (a rotation or revocation does too). Device revocation is still enforced on every check.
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
    const held = parseFeedCheckpointEtag(ifNoneMatch);
    if (held) {
      const fast = yield* orgRead(
        device.organizationId,
        Effect.gen(function* () {
          const tokenHash = yield* CurrentDeviceTokenHash;
          const state = yield* getFeedPollState(device.organizationId, device.subject, yield* nowIso, held);
          if (!state || state.deviceRevokedAt !== null) {
            return yield* unauthorized("Device credential has been revoked");
          }
          if (tokenHash !== undefined && !isValidDeviceTokenHash(state, tokenHash)) {
            return yield* unauthorized("Device credential is no longer valid");
          }
          // A held result whose time has come is released by the full pull below.
          if (state.feedSeq > after || state.resultDue || !state.checkpointCurrent) return null;
          // The caller's own tag: its cached checkpoint is still the one it names, not the current head.
          return { notModified: true, etag: feedCheckpointEtag(held) } as const;
        }),
      );
      if (fast) return fast;
    }

    return yield* orgTransaction(
      device.organizationId,
      Effect.gen(function* () {
        // The credential may have been revoked or replaced since authentication: re-check it under the lock.
        const tokenHash = yield* CurrentDeviceTokenHash;
        const link = yield* getLinkAuth(device.organizationId, device.subject, { lock: "share" });
        if (!link || link.deviceRevokedAt !== null) return yield* unauthorized("Device credential has been revoked");
        if (tokenHash !== undefined && !isValidDeviceTokenHash(link, tokenHash)) {
          return yield* unauthorized("Device credential is no longer valid");
        }
        // Read under the organization lock: the checkpoint time orders against every grant application.
        const at = yield* nowIso;
        yield* releaseDueResults(device.organizationId, device.subject, at);
        const entries = yield* readFeed(device.organizationId, device.subject, after);
        const event = yield* appendAudit(device.organizationId, {
          type: "feed-pulled",
          at,
          actor: { kind: "patient", id: device.subject },
          subject: device.subject,
          details: { after, count: entries.length },
        });
        const checkpoint = yield* signAsOrganization<AuditCheckpoint>(device.organizationId, {
          type: "audit-checkpoint",
          organizationId: device.organizationId,
          seq: event.seq,
          head: event.hash,
          at,
        });
        const keyId = checkpoint.signatures[0]?.keyId;
        if (!keyId) return yield* Effect.die(new Error("signed checkpoint carries no signature"));
        return {
          notModified: false as const,
          entries,
          checkpoint,
          etag: feedCheckpointEtag({ seq: event.seq, head: event.hash, keyId }),
        };
      }),
    );
  });
