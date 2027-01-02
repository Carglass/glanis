import type { ResultReview, ResultReviewReason, StaffRef, UnreviewedResult } from "@glanis/api-contract";
import { isCritical, isExternalAuthor, newId, type RecordContent, type RecordVersionHeader } from "@glanis/domain";
import * as Effect from "effect/Effect";
import { conflict, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import { getClinicalSettings } from "../repos/clinical-settings";
import { getStaff, listRecordStatusAssertions } from "../repos/encounters";
import { listOrderRecords } from "../repos/external-reports";
import { getLabOrder, type LabOrderRow, updateLabOrder } from "../repos/lab-orders";
import { getPatient } from "../repos/patients";
import { listRecordVersions, type UnsignedRecordVersion } from "../repos/records";
import {
  closeResultReview,
  getLatestReview,
  getResultReview,
  insertResultReview,
  listOpenOrderReviews,
  listOpenReviews,
  type ResultReviewRow,
} from "../repos/result-reviews";
import { actorOf, type ClinicianPrincipal, isoAt, nowIso, orgRead, orgTransaction } from "./context";
import { stateOf } from "./encounters/chart";
import { CLINICAL, PHYSICIAN, requireRole } from "./encounters/context";
import { staffRef } from "./encounters/views";
import { requireCurrentActor } from "./staff-authority";

/**
 * Review of results that came from outside. A filed report, each later version of it and the laboratory's withdrawal
 * of it each open a review, and a physician closes one by acknowledging it. None of this touches the result's release
 * to the patient, and releasing a result does not review it.
 *
 * A review is for the physician responsible for the order. Critical work that waits past the clinic's limit is
 * escalated: from then on it is for every physician of the clinic. That follows from `dueAt` alone, so no job has to
 * run for it, also when the node was down at the time.
 */

/** The current version of each of these records, leaving out retracted ones. */
export const standingVersions = (organizationId: string, recordIds: readonly string[]) =>
  Effect.gen(function* () {
    const standing: UnsignedRecordVersion[] = [];
    for (const recordId of new Set(recordIds)) {
      const versions = yield* listRecordVersions(organizationId, recordId);
      const { active } = stateOf(versions, yield* listRecordStatusAssertions(organizationId, recordId));
      standing.push(...active.values());
    }
    return standing;
  });

export const reportStatusOf = ({ header }: UnsignedRecordVersion) =>
  isExternalAuthor(header.body.author) ? header.body.author.status : undefined;

/** The laboratory has more to report, or withdrew what it reported. */
export const isIncomplete = (v: UnsignedRecordVersion) => ["partial", "cancelled"].includes(reportStatusOf(v) ?? "");

/** When critical work that the clinic received at `receivedAt` is overdue. */
export const criticalDueAt = (organizationId: string, receivedAt: string) =>
  Effect.map(getClinicalSettings(organizationId), ({ criticalReviewMinutes }) =>
    isoAt(Date.parse(receivedAt) + criticalReviewMinutes * 60_000),
  );

/**
 * Opens a review of a record's current version. What replaces a critical value is as urgent as that value, because
 * someone may have acted on it. Critical work that nobody has reviewed keeps its first deadline.
 */
export const openReview = (
  organizationId: string,
  { recordId, versionId, subject }: Pick<RecordVersionHeader, "recordId" | "versionId" | "subject">,
  input: {
    readonly orderId: string;
    readonly reason: ResultReviewReason;
    /** The reported values, and those they replace. */
    readonly contents: readonly RecordContent[];
    /** When the clinic received the report. A wait for a match counts too. */
    readonly receivedAt: string;
    readonly at: string;
  },
) =>
  Effect.gen(function* () {
    const last = yield* getLatestReview(organizationId, recordId);
    const waiting = last && last.reviewedBy === null ? last.dueAt : null;
    const dueAt =
      waiting ?? (input.contents.some(isCritical) ? yield* criticalDueAt(organizationId, input.receivedAt) : null);
    const { orderId, reason, at } = input;
    yield* insertResultReview(organizationId, {
      id: newId(),
      recordId,
      versionId,
      subject,
      orderId,
      reason,
      openedAt: at,
      dueAt,
    });
  });

/** Sets an order to what its standing reports say: awaiting a complete one, awaiting review, or reviewed. */
export const settleOrder = (order: LabOrderRow) =>
  Effect.gen(function* () {
    if (order.status === "draft" || order.status === "cancelled") return;
    const org = order.organizationId;
    const standing = yield* standingVersions(org, yield* listOrderRecords(org, order.id));
    // A result the laboratory withdrew is no result: the order waits for another or for its owner to cancel it.
    const status = !standing.some((v) => !isIncomplete(v))
      ? "placed"
      : (yield* listOpenOrderReviews(org, order.id)).length > 0
        ? "resulted"
        : "reviewed";
    if (status !== order.status) yield* updateLabOrder({ ...order, status });
  });

/** Names the physician each review is for: the order's owner or, when a nurse owns it, who authorized it. */
export const reviewViews = (organizationId: string, reviews: readonly ResultReviewRow[], now: string) =>
  Effect.gen(function* () {
    const orders = new Map<string, LabOrderRow>();
    for (const orderId of new Set(reviews.map((r) => r.orderId))) {
      const order = yield* getLabOrder(organizationId, orderId);
      if (order) orders.set(orderId, order);
    }
    const staff = yield* getStaff(organizationId, [
      ...[...orders.values()].flatMap((o) => [o.ownerId, o.authorizedBy ?? []].flat()),
      ...reviews.flatMap((r) => r.reviewedBy ?? []),
    ]);
    const physicianOf = (order: LabOrderRow | undefined) =>
      [order?.ownerId, order?.authorizedBy].find((id) => {
        const member = id ? staff.get(id) : undefined;
        return member?.active && member.role === "physician";
      }) ?? null;
    return reviews.map((r): ResultReview => {
      const physician = physicianOf(orders.get(r.orderId));
      const open = r.current && r.reviewedBy === null;
      return {
        id: r.id,
        recordId: r.recordId,
        versionId: r.versionId,
        orderId: r.orderId,
        reason: r.reason,
        openedAt: r.openedAt,
        open,
        dueAt: r.dueAt,
        physician: staffRef(staff, physician),
        // Without a physician to do it, the work is everyone's at once.
        escalated: open && (physician === null || (r.dueAt !== null && r.dueAt <= now)),
        reviewed:
          r.reviewedBy !== null && r.reviewedAt !== null
            ? { by: staffRef(staff, r.reviewedBy) as StaffRef, at: r.reviewedAt }
            : null,
      };
    });
  });

/** The clinic's results that wait for a physician. Like the outstanding orders, it names patients but no tests. */
export const unreviewedResults = (c: ClinicianPrincipal) =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    return yield* orgRead(
      c.organizationId,
      Effect.gen(function* () {
        const reviews = yield* listOpenReviews(c.organizationId);
        const views = yield* reviewViews(c.organizationId, reviews, yield* nowIso);
        const results: UnreviewedResult[] = [];
        for (const [i, view] of views.entries()) {
          const patient = yield* getPatient(c.organizationId, reviews[i]?.subject ?? "");
          if (!patient) return yield* Effect.die(new Error("a result has no patient"));
          const { subject, displayName, birthDate, mrn } = patient;
          results.push({ ...view, patient: { subject, displayName, birthDate, mrn } });
        }
        return { results };
      }),
    );
  });

/** Any physician of the clinic may review, so a colleague can cover. The review names who did. */
export const acknowledgeResult = (c: ClinicianPrincipal, id: string) =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    const org = c.organizationId;
    return yield* orgTransaction(
      org,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const review = yield* getResultReview(org, id);
        if (!review) return yield* notFound("Result review");
        const view = (r: ResultReviewRow, now: string) =>
          Effect.map(reviewViews(org, [r], now), ([v]) => v as ResultReview);
        const at = yield* nowIso;
        // A repeated request, whose first answer may have been lost.
        if (review.reviewedBy === c.clinicianId) return yield* view(review, at);
        if (!review.current)
          return yield* conflict("This result changed since you opened it. Refresh the chart and review it again.");
        if (review.reviewedBy !== null) return yield* conflict("Another physician already reviewed this result.");
        yield* closeResultReview(org, id, c.clinicianId, at);
        const { recordId, versionId, orderId, reason } = review;
        yield* appendAudit(org, {
          type: "result-acknowledged",
          at,
          actor: actorOf(c),
          subject: review.subject,
          details: { reviewId: id, recordId, versionId, orderId, reason },
        });
        const order = yield* getLabOrder(org, orderId);
        if (order) yield* settleOrder(order);
        return yield* view({ ...review, reviewedBy: c.clinicianId, reviewedAt: at }, at);
      }),
    );
  });
