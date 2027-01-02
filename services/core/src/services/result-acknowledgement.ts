import type { ResultAcknowledgement, ResultReview } from "@glanis/api-contract";
import { Crypto, hashCanonical } from "@glanis/domain";
import * as Effect from "effect/Effect";
import { conflict, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import { getLabOrder } from "../repos/lab-orders";
import { closeResultReview, getResultReview, type ResultReviewRow } from "../repos/result-reviews";
import { actorOf, type ClinicianPrincipal, nowIso, orgTransaction } from "./context";
import { PHYSICIAN, requireRole } from "./encounters/context";
import { newRecord, publish } from "./encounters/publication";
import { followSignedNote, openTask } from "./follow-ups";
import { requireActiveOwner } from "./lab-orders";
import { reviewViews, settleOrder, standingVersions } from "./result-reviews";
import { requireCurrentActor } from "./staff-authority";

/**
 * A physician acknowledges a result and, in the same step, may assign a follow-up and sign a note to the patient. All
 * of it is saved or none of it. Any physician of the clinic may do it, so a colleague can cover. The review names who
 * did.
 */
export const acknowledgeResult = (c: ClinicianPrincipal, id: string, input: ResultAcknowledgement) =>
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
        const requestHash = hashCanonical(yield* Crypto, input);
        if (review.reviewedBy === c.clinicianId) {
          // A repeated request, whose first answer may have been lost.
          if (review.requestHash === requestHash) return yield* view(review, at);
          return yield* conflict("You already reviewed this result. Refresh the chart to see what was saved.");
        }
        if (!review.current)
          return yield* conflict("This result changed since you opened it. Refresh the chart and review it again.");
        if (review.reviewedBy !== null) return yield* conflict("Another physician already reviewed this result.");
        const { recordId, versionId, orderId, reason, subject } = review;
        const { followUp, note } = input;
        if (followUp) yield* requireActiveOwner(org, followUp.ownerId);
        if (note?.contactOwnerId) yield* requireActiveOwner(org, note.contactOwnerId);

        yield* closeResultReview(org, id, c.clinicianId, at, requestHash);
        yield* appendAudit(org, {
          type: "result-acknowledged",
          at,
          actor: actorOf(c),
          subject,
          details: { reviewId: id, recordId, versionId, orderId, reason },
        });
        if (followUp) yield* openTask(c, { subject, recordId }, followUp, at);
        if (note) {
          const [result] = yield* standingVersions(org, [recordId]);
          if (!result) return yield* Effect.die(new Error("a current review has no standing result"));
          const { title, effectiveAt } = result.content;
          // It repeats what the result says, so it is as sensitive.
          const signed = yield* publish(
            c,
            subject,
            newRecord("results", result.header.body.labels, {
              title: `Note: ${title}`.slice(0, 500),
              text: note.text,
              ...(effectiveAt === undefined ? {} : { effectiveAt }),
              interprets: { recordId, versionId },
            }),
            at,
            at,
          );
          yield* followSignedNote(c, signed, at, note.contactOwnerId);
        }
        const order = yield* getLabOrder(org, orderId);
        if (order) yield* settleOrder(order);
        return yield* view({ ...review, reviewedBy: c.clinicianId, reviewedAt: at, requestHash }, at);
      }),
    );
  });
