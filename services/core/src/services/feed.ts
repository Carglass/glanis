import type { Unauthorized } from "@glanis/api-contract";
import type { AuditCheckpoint, Crypto, Signed } from "@glanis/domain";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { OrgSigner, OrgSignerError } from "../crypto/org-signer";
import { unauthorized } from "../errors";
import { appendAudit, auditHead } from "../repos/audit";
import { readFeed } from "../repos/feed";
import { getLink, isValidDeviceTokenHash } from "../repos/patients";
import { CurrentDeviceTokenHash, type DevicePrincipal, nowIso, orgTransaction } from "./context";
import { signAsOrganization } from "./org-keys";

/**
 * A device pulls its feed from a cursor. The pull itself is audited (kept on
 * the node only) and every batch carries a checkpoint of the organization's
 * audit chain, signed by the organization via `OrgSigner` (ADR-0002 §5, ADR-0010 §1).
 */
export const pullFeed = (
  device: DevicePrincipal,
  after: number,
): Effect.Effect<
  { entries: import("@glanis/api-contract").FeedEntry[]; checkpoint: Signed<AuditCheckpoint> },
  Unauthorized | SqlError | OrgSignerError,
  SqlClient.SqlClient | Crypto | OrgSigner
> =>
  orgTransaction(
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
      return { entries, checkpoint };
    }),
  );
