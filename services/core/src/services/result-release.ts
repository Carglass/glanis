import {
  type AuditActor,
  type CategoryId,
  type OrganizationId,
  RELEASE_REVIEWED_CATEGORIES,
  Subject,
  VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import { conflict, notFound } from "../errors";
import { appendAuditBatch } from "../repos/audit";
import { getClinicalSettings } from "../repos/clinical-settings";
import { appendFeedBatch, recordsInFeed } from "../repos/feed";
import { deleteResultHolds, insertResultHolds, listResultHolds, type ResultHold } from "../repos/result-holds";
import { type ClinicianPrincipal, DAY_MS, isoAt, nowIso, orgTransaction } from "./context";
import { actorOf, PHYSICIAN, requireRole } from "./encounters/context";
import { requireCurrentActor } from "./staff-authority";

/**
 * Result release policy (docs/intent/structured-clinical-record.md). A held result is signed and stored
 * like any record, but its feed entry is written only when it is released, so the patient's device and
 * every clinic the patient shares with see it from then on. The policy in force at sign-off decides.
 */

export interface SignedVersionRef {
  readonly versionId: string;
  readonly recordId: string;
  readonly category: CategoryId;
  /** `null` for a record's first version. */
  readonly previousVersionId: string | null;
  /** It adds results to a partial report, so releasing the partial one did not release it. */
  readonly completesPartial?: boolean;
}

/**
 * Puts newly signed versions in the patient's feed, or holds them. A result or imaging report is held
 * when the clinic releases after review. A later version joins its record's open hold, keeping the chain
 * together; a correction to a result the patient already has goes out at once. Callers hold the
 * organization transaction.
 */
export const feedOrHold = (
  organizationId: string,
  subject: string,
  versions: readonly SignedVersionRef[],
  at: string,
) =>
  Effect.gen(function* () {
    const reviewed = versions.filter((v) => RELEASE_REVIEWED_CATEGORIES.includes(v.category));
    const holds: ResultHold[] = [];
    if (reviewed.length > 0) {
      const open = new Map((yield* listResultHolds(organizationId, { subject })).map((h) => [h.recordId, h.releaseAt]));
      const settings = yield* getClinicalSettings(organizationId);
      const releaseAt =
        settings.resultRelease === "clinician-review" ? isoAt(Date.parse(at) + settings.resultHoldDays * DAY_MS) : null;
      // A correction whose record never reached the patient (its held versions were retracted) is new to them.
      const corrections = reviewed.filter(
        (v) => v.previousVersionId !== null && !v.completesPartial && !open.has(v.recordId),
      );
      const fed =
        releaseAt === null
          ? new Set<string>()
          : yield* recordsInFeed(
              organizationId,
              subject,
              corrections.map((v) => v.recordId),
            );
      for (const v of reviewed) {
        const until = open.get(v.recordId) ?? (fed.has(v.recordId) ? null : releaseAt);
        if (until !== null) {
          holds.push({ versionId: v.versionId, recordId: v.recordId, subject, releaseAt: until });
          open.set(v.recordId, until);
        }
      }
    }
    const held = new Set(holds.map((h) => h.versionId));
    yield* appendFeedBatch(
      organizationId,
      subject,
      versions
        .filter((v) => !held.has(v.versionId))
        .map((v) => ({ kind: "record-version", at, versionId: v.versionId })),
    );
    yield* insertResultHolds(organizationId, holds);
  });

const release = (
  organizationId: OrganizationId,
  subject: string,
  holds: readonly ResultHold[],
  at: string,
  actor: AuditActor,
) =>
  Effect.gen(function* () {
    if (holds.length === 0) return [];
    yield* appendFeedBatch(
      organizationId,
      subject,
      holds.map((h) => ({ kind: "record-version", at, versionId: h.versionId })),
    );
    yield* deleteResultHolds(organizationId, { versionIds: holds.map((h) => h.versionId) });
    yield* appendAuditBatch(
      organizationId,
      holds.map((h) => ({
        type: "result-released" as const,
        at,
        actor,
        subject: Subject.make(subject),
        details: { recordId: h.recordId, versionId: h.versionId },
      })),
    );
    return holds.map((h) => VersionId.make(h.versionId));
  });

/**
 * Releases a patient's holds whose period has ended. Runs lazily inside the caller's organization
 * transaction (feed pulls), like grant expiry.
 */
export const releaseDueResults = (organizationId: OrganizationId, subject: string, at: string) =>
  Effect.flatMap(listResultHolds(organizationId, { subject, dueBy: at }), (holds) =>
    release(organizationId, subject, holds, at, { kind: "system", id: "result-release" }),
  );

/**
 * A physician releases one held result now: every held version of the record, oldest first. The newest
 * held version must be the one they reviewed, so a correction signed meanwhile is not released unseen.
 */
export const releaseResult = (c: ClinicianPrincipal, recordId: string, expectedVersionId: string) =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const holds = yield* listResultHolds(c.organizationId, { recordId });
        const subject = holds[0]?.subject;
        if (subject === undefined) return yield* notFound("Held result");
        if (holds.at(-1)?.versionId !== expectedVersionId)
          return yield* conflict("This result changed since you opened it. Refresh and review it before releasing.");
        const at = yield* nowIso;
        return { released: yield* release(c.organizationId, subject, holds, at, actorOf(c)) };
      }),
    );
  });
