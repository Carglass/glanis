import type { ResultHold, ResultHoldTarget } from "@glanis/api-contract";
import {
  type AuditActor,
  type CategoryId,
  newId,
  type OrganizationId,
  type RecordContent,
  Subject,
  VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import { conflict, notFound } from "../errors";
import { appendAudit, appendAuditBatch } from "../repos/audit";
import { getClinicalSettings } from "../repos/clinical-settings";
import { getStaff } from "../repos/encounters";
import { getReportFiledAs } from "../repos/external-reports";
import { appendFeedBatch, recordsInFeed } from "../repos/feed";
import { getLabOrder } from "../repos/lab-orders";
import { getPatient } from "../repos/patients";
import {
  endResultHold,
  getResultHold,
  insertResultHold,
  listResultHolds,
  type ResultHoldRow,
} from "../repos/result-holds";
import {
  deleteUnreleased,
  insertUnreleased,
  listUnreleased,
  type UnreleasedVersion,
} from "../repos/unreleased-versions";
import { type ClinicianPrincipal, DAY_MS, isoAt, nowIso, orgTransaction } from "./context";
import { actorOf, PHYSICIAN, requireRole } from "./encounters/context";
import { staffRef } from "./encounters/views";
import { standingVersions } from "./result-reviews";
import { requireCurrentActor } from "./staff-authority";

/**
 * When signed results and imaging reports reach the patient (docs/intent/structured-clinical-record.md). An
 * unreleased version is signed and stored like any record, but its feed entry is written only when it is released,
 * so the patient's device and every clinic the patient shares with see it from then on.
 *
 * Laboratory results go out at once. Only a physician's hold keeps them back, and only for one patient, order or
 * result, until someone lifts it. Imaging reports follow the clinic's setting at sign-off. Whether anyone reviewed a
 * result plays no part.
 */

export interface SignedVersionRef {
  readonly versionId: string;
  readonly recordId: string;
  readonly category: CategoryId;
  /** `null` for a record's first version. */
  readonly previousVersionId: string | null;
  /** The laboratory order a report was filed for. */
  readonly orderId?: string;
  readonly interprets?: RecordContent["interprets"];
  /** It withdraws the result. No hold may keep that from a patient who has the result. */
  readonly cancels?: boolean;
}

/**
 * Whether a hold keeps a result back. An interpretation repeats its report, so a hold on the report covers it too. A
 * hold on a whole patient leaves alone the results they already follow: later versions of those need their own hold.
 */
const covers = (
  hold: ResultHoldRow,
  v: Pick<UnreleasedVersion, "recordId" | "orderId" | "interpretsRecord">,
  known: ReadonlySet<string>,
) =>
  hold.recordId !== null
    ? hold.recordId === v.recordId || hold.recordId === v.interpretsRecord
    : hold.orderId !== null
      ? hold.orderId === v.orderId
      : !known.has(v.recordId);

/**
 * Puts newly signed versions in the patient's feed, or keeps them back. A later version joins its record's
 * unreleased ones, keeping the chain together. Callers hold the organization transaction.
 */
export const feedOrHold = (
  organizationId: string,
  subject: string,
  versions: readonly SignedVersionRef[],
  at: string,
) =>
  Effect.gen(function* () {
    const waiting: UnreleasedVersion[] = [];
    const obsolete = new Set<string>();
    const timed = versions.filter((v) => v.category === "results" || v.category === "imaging");
    if (timed.length > 0) {
      const open = new Map((yield* listUnreleased(organizationId, { subject })).map((u) => [u.recordId, u.releaseAt]));
      const holds = yield* listResultHolds(organizationId, subject);
      const settings = yield* getClinicalSettings(organizationId);
      // A later version whose record never reached the patient (its unreleased ones were retracted) is new to them.
      const known = yield* recordsInFeed(
        organizationId,
        subject,
        timed.flatMap((v) => (v.previousVersionId === null ? [] : v.recordId)),
      );
      for (const v of timed) {
        const { interprets } = v;
        // The patient never had this note, and the result it is about has changed: correcting it does not send it.
        if (interprets && v.previousVersionId !== null && !known.has(v.recordId)) {
          const [result] = yield* standingVersions(organizationId, [interprets.recordId]);
          if (result?.header.body.versionId !== interprets.versionId) {
            obsolete.add(v.versionId);
            continue;
          }
        }
        const report = interprets && (yield* getReportFiledAs(organizationId, interprets.versionId));
        const version = {
          versionId: v.versionId,
          recordId: v.recordId,
          subject,
          orderId: v.orderId ?? report?.orderId ?? null,
          interpretsRecord: interprets?.recordId ?? null,
        };
        if (v.cancels && known.has(v.recordId)) continue;
        const joined = open.get(v.recordId);
        const releaseAt =
          joined !== undefined
            ? joined
            : v.category === "results"
              ? holds.some((h) => covers(h, version, known))
                ? null
                : undefined
              : settings.imagingRelease === "clinician-review" && !known.has(v.recordId)
                ? isoAt(Date.parse(at) + settings.imagingHoldDays * DAY_MS)
                : undefined;
        if (releaseAt === undefined) continue;
        waiting.push({ ...version, releaseAt });
        open.set(v.recordId, releaseAt);
      }
    }
    const kept = new Set(waiting.map((u) => u.versionId));
    yield* appendFeedBatch(
      organizationId,
      subject,
      versions
        .filter((v) => !kept.has(v.versionId) && !obsolete.has(v.versionId))
        .map((v) => ({ kind: "record-version", at, versionId: v.versionId })),
    );
    yield* insertUnreleased(organizationId, waiting);
  });

const release = (
  organizationId: OrganizationId,
  subject: string,
  versions: readonly UnreleasedVersion[],
  at: string,
  actor: AuditActor,
) =>
  Effect.gen(function* () {
    if (versions.length === 0) return [];
    yield* appendFeedBatch(
      organizationId,
      subject,
      versions.map((h) => ({ kind: "record-version", at, versionId: h.versionId })),
    );
    yield* deleteUnreleased(organizationId, { versionIds: versions.map((h) => h.versionId) });
    yield* appendAuditBatch(
      organizationId,
      versions.map((h) => ({
        type: "result-released" as const,
        at,
        actor,
        subject: Subject.make(subject),
        details: { recordId: h.recordId, versionId: h.versionId },
      })),
    );
    return versions.map((h) => VersionId.make(h.versionId));
  });

/**
 * Releases a patient's versions whose date has come. Runs lazily inside the caller's organization transaction
 * (feed pulls), like grant expiry.
 */
export const releaseDueResults = (organizationId: OrganizationId, subject: string, at: string) =>
  Effect.flatMap(listUnreleased(organizationId, { subject, dueBy: at }), (due) =>
    release(organizationId, subject, due, at, { kind: "system", id: "result-release" }),
  );

/**
 * A physician releases one imaging report now: every unreleased version of the record, oldest first. The newest must
 * be the one they reviewed, so a correction signed meanwhile is not released unseen.
 */
export const releaseResult = (c: ClinicianPrincipal, recordId: string, expectedVersionId: string) =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const versions = yield* listUnreleased(c.organizationId, { recordId });
        const subject = versions[0]?.subject;
        if (subject === undefined) return yield* notFound("Held report");
        if (versions.some((v) => v.releaseAt === null))
          return yield* conflict("A physician holds this result for a recorded reason. Lift the hold instead.");
        if (versions.at(-1)?.versionId !== expectedVersionId)
          return yield* conflict("This report changed since you opened it. Refresh and review it before releasing.");
        const at = yield* nowIso;
        return { released: yield* release(c.organizationId, subject, versions, at, actorOf(c)) };
      }),
    );
  });

const targetOf = ({ orderId, recordId }: Pick<ResultHoldRow, "orderId" | "recordId">): ResultHoldTarget =>
  orderId !== null
    ? { kind: "order", orderId }
    : recordId !== null
      ? { kind: "result", recordId }
      : { kind: "patient" };

export const holdViews = (organizationId: string, holds: readonly ResultHoldRow[]) =>
  Effect.map(
    getStaff(
      organizationId,
      holds.map((h) => h.setBy),
    ),
    (staff) =>
      holds.map((h): ResultHold => ({
        id: h.id,
        target: targetOf(h),
        reason: h.reason,
        setBy: staffRef(staff, h.setBy) as ResultHold["setBy"],
        setAt: h.setAt,
      })),
  );

/** Keeps a patient's results back from now on. What they already have stays with them. */
export const holdResults = (c: ClinicianPrincipal, subject: string, target: ResultHoldTarget, reason: string) =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    const org = c.organizationId;
    return yield* orgTransaction(
      org,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const patient = yield* getPatient(org, subject);
        if (!patient) return yield* notFound("Patient");
        if (target.kind === "order") {
          const order = yield* getLabOrder(org, target.orderId);
          if (order?.subject !== subject || order.flag === "retracted-wrong-patient")
            return yield* notFound("Laboratory order");
        } else if (target.kind === "result") {
          const [version] = yield* standingVersions(org, [target.recordId]);
          const header = version?.header.body;
          if (header?.subject !== subject || header.category !== "results") return yield* notFound("Result");
        }
        const hold = {
          id: newId(),
          subject: patient.subject,
          orderId: target.kind === "order" ? target.orderId : null,
          recordId: target.kind === "result" ? target.recordId : null,
          reason,
          setBy: c.clinicianId,
          setAt: yield* nowIso,
        };
        const inForce = yield* listResultHolds(org, subject);
        if (inForce.some((h) => h.orderId === hold.orderId && h.recordId === hold.recordId))
          return yield* conflict("This is already held.");
        yield* insertResultHold(org, hold);
        yield* appendAudit(org, {
          type: "result-hold-set",
          at: hold.setAt,
          actor: actorOf(c),
          subject: patient.subject,
          details: { holdId: hold.id, ...target, reason },
        });
        const [view] = yield* holdViews(org, [{ ...hold, liftedAt: null }]);
        return view as ResultHold;
      }),
    );
  });

/** Ends a hold, whoever set it, and releases every version that no other hold keeps back. */
export const liftResultHold = (c: ClinicianPrincipal, id: string) =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    const org = c.organizationId;
    return yield* orgTransaction(
      org,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const hold = yield* getResultHold(org, id);
        if (!hold) return yield* notFound("Result hold");
        if (hold.liftedAt !== null) return yield* conflict("This hold was already lifted.");
        const at = yield* nowIso;
        yield* endResultHold(org, id, c.clinicianId, at);
        yield* appendAudit(org, {
          type: "result-hold-lifted",
          at,
          actor: actorOf(c),
          subject: hold.subject,
          details: { holdId: id, ...targetOf(hold) },
        });
        const { subject } = hold;
        const held = (yield* listUnreleased(org, { subject })).filter((v) => v.releaseAt === null);
        const rest = yield* listResultHolds(org, subject);
        const known = yield* recordsInFeed(
          org,
          subject,
          held.map((v) => v.recordId),
        );
        const free = held.filter((v) => !rest.some((h) => covers(h, v, known)));
        return { released: yield* release(org, subject, free, at, actorOf(c)) };
      }),
    );
  });
