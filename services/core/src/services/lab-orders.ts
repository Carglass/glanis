import type {
  LabOrder,
  LabOrderFlag,
  LabOrderInput,
  LabOrderReconciliationInput,
  LabOrderTracking,
  LabRequisition,
  StaffRef,
} from "@glanis/api-contract";
import { type ClinicianLabel, type Coding, hashCanonical, Crypto, type Subject } from "@glanis/domain";
import * as Effect from "effect/Effect";
import { conflict, invalid, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import { type EncounterRow, getEncounter, getStaff, isMisfiled } from "../repos/encounters";
import {
  getLabOrder,
  insertLabOrder,
  type LabOrderRow,
  listOutstandingLabOrders,
  listVisitLabOrders,
  updateLabOrder,
} from "../repos/lab-orders";
import { getOrganizationPublic } from "../repos/organizations";
import { getPatient, type Patient } from "../repos/patients";
import { actorOf, type ClinicianPrincipal, DAY_MS, isoAt, nowIso, nowMillis, orgRead, orgTransaction } from "./context";
import { CLINICAL, PHYSICIAN, requireRole } from "./encounters/context";
import { staffRef } from "./encounters/views";
import { LabGateway, type LabOrderMessage } from "./lab-gateway";
import { requireCurrentActor } from "./staff-authority";

/**
 * Laboratory orders. Nurses and physicians draft them on an open visit and a physician authorizes them. Sending is a
 * separate step that can be repeated: the laboratory recognises an order by its id. Closing or retracting the visit
 * only flags its orders. A cancelled order stays outstanding until the laboratory acknowledges the cancellation.
 * A physician closes a flag by recording what the laboratory said, which changes nothing else about the order.
 */

const sameCode = (a: Coding) => (b: Coding) => a.system === b.system && a.code === b.code;

/** An order is as sensitive as its visit and the diagnoses it is for. It never loses a label it had. */
export const labOrderLabels = (
  order: Pick<LabOrderRow, "labels" | "diagnoses">,
  documentation: EncounterRow["documentation"],
): ClinicianLabel[] => [
  ...new Set([
    ...order.labels,
    ...documentation.labels,
    ...documentation.diagnoses
      .filter((d) => order.diagnoses.some((x) => sameCode(d.code)(x.code)))
      .flatMap((d) => d.labels ?? []),
  ]),
];

const patientRef = ({ subject, displayName, birthDate, mrn }: Patient) => ({ subject, displayName, birthDate, mrn });

/**
 * Shows an order whose visit was retracted as another patient's without the patient or the visit. The laboratory's own
 * words and the reconciliation's note go too, since they may name the test or the patient.
 */
const trackingView = (o: LabOrderRow, patient: Patient, staff: Parameters<typeof staffRef>[0]): LabOrderTracking => {
  const misfiled = o.flag === "retracted-wrong-patient";
  return {
    id: o.id,
    encounterId: misfiled ? null : o.encounterId,
    patient: misfiled ? null : patientRef(patient),
    status: o.status,
    owner: staffRef(staff, o.ownerId) as StaffRef,
    expectedBy: o.expectedBy,
    placedAt: o.authorizedAt,
    destination: o.destination,
    delivery: o.deliveryStatus && {
      status: o.deliveryStatus,
      attempts: o.deliveryAttempts,
      at: o.deliveryAt,
      error: misfiled ? null : o.deliveryError,
    },
    cancellation: o.cancellationStatus && {
      status: o.cancellationStatus,
      attempts: o.cancellationAttempts,
      at: o.cancellationAt,
      error: misfiled ? null : o.cancellationError,
    },
    requisitionIssuedAt: o.requisitionIssuedAt,
    flag:
      o.flag && o.flaggedAt
        ? {
            reason: o.flag,
            since: o.flaggedAt,
            reconciliation:
              o.reconciledAt && o.reconciliationOutcome
                ? {
                    by: staffRef(staff, o.reconciledBy) as StaffRef,
                    at: o.reconciledAt,
                    outcome: o.reconciliationOutcome,
                    note: misfiled ? null : o.reconciliationNote,
                  }
                : null,
          }
        : null,
  };
};

const loadPeople = (organizationId: string, orders: readonly LabOrderRow[]) =>
  Effect.gen(function* () {
    const staff = yield* getStaff(
      organizationId,
      orders.flatMap((o) => [o.ownerId, o.draftedBy, o.authorizedBy, o.reconciledBy].filter((id) => id !== null)),
    );
    const patients = new Map<Subject, Patient>();
    for (const subject of new Set(orders.map((o) => o.subject))) {
      const patient = yield* getPatient(organizationId, subject);
      if (!patient) return yield* Effect.die(new Error("a laboratory order has no patient"));
      patients.set(subject, patient);
    }
    return { patient: (o: LabOrderRow) => patients.get(o.subject) as Patient, staff };
  });

const trackingViews = (organizationId: string, orders: readonly LabOrderRow[]) =>
  Effect.map(loadPeople(organizationId, orders), ({ patient, staff }) =>
    orders.map((o) => trackingView(o, patient(o), staff)),
  );

const orderViews = (organizationId: string, orders: readonly LabOrderRow[]) =>
  Effect.map(loadPeople(organizationId, orders), ({ patient, staff }) =>
    orders.map((o): LabOrder => ({
      ...trackingView(o, patient(o), staff),
      title: o.title,
      code: o.code,
      instructions: o.instructions,
      diagnoses: o.diagnoses,
      labels: o.labels,
      draftedBy: staffRef(staff, o.draftedBy) as StaffRef,
      authorizedBy: staffRef(staff, o.authorizedBy),
      cancelReason: o.cancelReason,
      signed: o.versionId !== null,
    })),
  );

const orderView = (o: LabOrderRow) => Effect.map(orderViews(o.organizationId, [o]), ([view]) => view as LabOrder);
const tracked = (o: LabOrderRow) =>
  Effect.map(trackingViews(o.organizationId, [o]), ([view]) => view as LabOrderTracking);

/** The visit, unless it was retracted as another patient's. */
const findVisit = (c: ClinicianPrincipal, encounterId: string) =>
  Effect.gen(function* () {
    const visit = yield* getEncounter(c.organizationId, encounterId);
    if (!visit) return yield* notFound("Encounter");
    if (yield* isMisfiled(visit)) return yield* notFound("Visit retracted as wrong patient");
    return visit;
  });

const UNRECONCILED = {
  reconciledBy: null,
  reconciledAt: null,
  reconciliationOutcome: null,
  reconciliationNote: null,
} as const;

const findOrder = (c: ClinicianPrincipal, orderId: string) =>
  Effect.gen(function* () {
    const order = yield* getLabOrder(c.organizationId, orderId);
    return order ?? (yield* notFound("Laboratory order"));
  });

const requireInProgress = (visit: EncounterRow) =>
  visit.status === "in_progress"
    ? Effect.void
    : Effect.fail(conflict("Laboratory orders are placed while the visit is being documented."));

const requireActiveOwner = (organizationId: string, ownerId: string) =>
  Effect.gen(function* () {
    const owner = (yield* getStaff(organizationId, [ownerId])).get(ownerId);
    if (!owner?.active || !CLINICAL.some((role) => role === owner.role))
      return yield* invalid("The owner must be an active nurse or physician of this clinic", { missing: ["ownerId"] });
  });

export const auditFlagged = (
  c: ClinicianPrincipal,
  subject: Subject,
  orderIds: readonly string[],
  reason: LabOrderFlag,
  at: string,
) =>
  orderIds.length === 0
    ? Effect.void
    : Effect.asVoid(
        appendAudit(c.organizationId, {
          type: "lab-orders-flagged",
          at,
          actor: actorOf(c),
          subject,
          details: { orderIds, reason },
        }),
      );

const auditOrder = (
  c: ClinicianPrincipal,
  type:
    | "lab-order-placed"
    | "lab-order-cancelled"
    | "lab-order-sent"
    | "lab-order-answered"
    | "lab-requisition-issued"
    | "lab-order-reconciled",
  order: LabOrderRow,
  at: string,
  details: Record<string, unknown> = {},
) =>
  appendAudit(c.organizationId, {
    type,
    at,
    actor: actorOf(c),
    subject: order.subject,
    details: { orderId: order.id, ...details },
  });

/** Shows clinical content: an institutional read, audited like opening the visit. */
export const visitLabOrders = (c: ClinicianPrincipal, encounterId: string) =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const visit = yield* findVisit(c, encounterId);
        yield* appendAudit(c.organizationId, {
          type: "chart-viewed",
          at: yield* nowIso,
          actor: actorOf(c),
          subject: visit.subject,
          details: { encounterId },
        });
        return {
          orders: yield* orderViews(c.organizationId, yield* listVisitLabOrders(c.organizationId, encounterId)),
        };
      }),
    );
  });

/** The clinic's orders that still need someone. Like the visit tracker, it names patients but no tests. */
export const outstandingLabOrders = (c: ClinicianPrincipal) =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    return yield* orgRead(
      c.organizationId,
      Effect.gen(function* () {
        return {
          orders: yield* trackingViews(c.organizationId, yield* listOutstandingLabOrders(c.organizationId)),
        };
      }),
    );
  });

export const draftLabOrder = (c: ClinicianPrincipal, encounterId: string, input: LabOrderInput) =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const crypto = yield* Crypto;
        const visit = yield* findVisit(c, encounterId);
        const id = input.submissionId.toLowerCase();
        const { title, code, instructions, expectedBy } = input;
        const ownerId = input.ownerId ?? c.clinicianId;
        const asked = (
          o: Pick<LabOrderRow, "title" | "code" | "instructions" | "expectedBy" | "ownerId">,
          codes: readonly Coding[],
        ) =>
          hashCanonical(crypto, {
            encounterId,
            title: o.title,
            code: o.code,
            instructions: o.instructions,
            expectedBy: o.expectedBy,
            ownerId: o.ownerId,
            diagnoses: codes.map((d) => [d.system, d.code]),
          });
        const existing = yield* getLabOrder(c.organizationId, id);
        if (existing) {
          const repeated =
            existing.encounterId === encounterId &&
            existing.draftedBy === c.clinicianId &&
            (input.labels ?? []).every((label) => existing.labels.includes(label)) &&
            asked(
              existing,
              existing.diagnoses.map((d) => d.code),
            ) === asked({ ...input, ownerId }, input.diagnoses);
          if (!repeated) return yield* conflict("Submission ID already used for another laboratory order.");
          return yield* orderView(existing);
        }
        yield* requireInProgress(visit);
        yield* requireActiveOwner(c.organizationId, ownerId);
        // A day's slack covers clinics whose calendar is behind UTC.
        if (expectedBy < isoAt((yield* nowMillis) - DAY_MS).slice(0, 10))
          return yield* invalid("The expected return is in the past", { missing: ["expectedBy"] });
        const diagnoses: { code: Coding; title: string }[] = [];
        for (const wanted of input.diagnoses) {
          const found = visit.documentation.diagnoses.find((d) => sameCode(wanted)(d.code));
          if (!found)
            return yield* invalid("The order names a diagnosis that is not on the visit", { missing: ["diagnoses"] });
          diagnoses.push({ code: wanted, title: found.title });
        }
        const order: LabOrderRow = {
          organizationId: c.organizationId,
          id,
          encounterId,
          subject: visit.subject,
          title,
          code,
          instructions,
          diagnoses,
          labels: labOrderLabels({ labels: input.labels ?? [], diagnoses }, visit.documentation),
          ownerId,
          expectedBy,
          status: "draft",
          draftedBy: c.clinicianId,
          draftedAt: yield* nowIso,
          authorizedBy: null,
          authorizedAt: null,
          message: null,
          cancelledBy: null,
          cancelledAt: null,
          cancelReason: null,
          destination: null,
          deliveryStatus: null,
          deliveryAttempts: 0,
          deliveryAt: null,
          deliveryError: null,
          cancellationStatus: null,
          cancellationAttempts: 0,
          cancellationAt: null,
          cancellationError: null,
          flag: null,
          flaggedAt: null,
          requisitionIssuedAt: null,
          ...UNRECONCILED,
          versionId: null,
        };
        yield* insertLabOrder(order);
        return yield* orderView(order);
      }),
    );
  });

/** Places a draft. A draft never changes, so what the physician authorizes is what they read. */
export const authorizeLabOrder = (c: ClinicianPrincipal, orderId: string) =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const order = yield* findOrder(c, orderId);
        const visit = yield* findVisit(c, order.encounterId);
        if (order.status === "placed") return yield* orderView(order);
        if (order.status !== "draft") return yield* conflict(`This order is ${order.status} and cannot be authorized`);
        yield* requireInProgress(visit);
        yield* requireActiveOwner(c.organizationId, order.ownerId);
        if (!order.diagnoses.every((d) => visit.documentation.diagnoses.some((x) => sameCode(d.code)(x.code))))
          return yield* conflict("A diagnosis of this order is no longer on the visit. Cancel it and draft another.");
        const at = yield* nowIso;
        const next: LabOrderRow = {
          ...order,
          status: "placed",
          labels: labOrderLabels(order, visit.documentation),
          authorizedBy: c.clinicianId,
          authorizedAt: at,
        };
        yield* updateLabOrder(next);
        yield* auditOrder(c, "lab-order-placed", next, at);
        return yield* orderView(next);
      }),
    );
  });

export const cancelLabOrder = (c: ClinicianPrincipal, orderId: string, reason: string) =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const order = yield* findOrder(c, orderId);
        if (order.status !== "draft") yield* requireRole(c, PHYSICIAN);
        if (order.status === "cancelled") return yield* tracked(order);
        if (order.status !== "draft" && order.status !== "placed")
          return yield* conflict(`This order is ${order.status} and can no longer be cancelled`);
        const at = yield* nowIso;
        // A printed requisition can still be used, at any laboratory, until someone there says otherwise.
        const requisitionOut = order.requisitionIssuedAt !== null && order.reconciliationOutcome !== "will-not-run";
        const raised = requisitionOut && (order.flag === null || order.reconciledAt !== null);
        const flag = order.flag ?? "requisition-issued";
        const next: LabOrderRow = {
          ...order,
          ...(raised ? { flag, flaggedAt: at, ...UNRECONCILED } : {}),
          status: "cancelled",
          cancelledBy: c.clinicianId,
          cancelledAt: at,
          cancelReason: reason,
          // Even a failed send may have reached the laboratory, so only one never attempted needs no cancellation.
          cancellationStatus: order.deliveryStatus === null ? null : "pending",
        };
        yield* updateLabOrder(next);
        yield* auditOrder(c, "lab-order-cancelled", next, at);
        if (raised) yield* auditFlagged(c, order.subject, [order.id], flag, at);
        return yield* tracked(next);
      }),
    );
  });

/** What the laboratory is told, with the patient's details and the labels as they stand now. */
const orderMessage = (order: LabOrderRow) =>
  Effect.gen(function* () {
    const org = order.organizationId;
    const patient = yield* getPatient(org, order.subject);
    const clinic = yield* getOrganizationPublic(org);
    const visit = yield* getEncounter(org, order.encounterId);
    const { authorizedBy, authorizedAt } = order;
    if (!patient || !clinic || !visit || authorizedBy === null || authorizedAt === null)
      return yield* Effect.die(new Error("a placed laboratory order is incomplete"));
    const message: LabOrderMessage = {
      orderId: order.id,
      clinic: { id: clinic.id, name: clinic.name },
      patient: { mrn: patient.mrn, displayName: patient.displayName, birthDate: patient.birthDate },
      test: { title: order.title, code: order.code },
      instructions: order.instructions,
      diagnoses: order.diagnoses,
      sensitivity: labOrderLabels(order, visit.documentation),
      authorizedBy: (yield* getStaff(org, [authorizedBy])).get(authorizedBy)?.displayName ?? authorizedBy,
      authorizedAt,
    };
    return message;
  });

/**
 * Sends the order, or the cancellation of a cancelled one. The attempt is committed before the laboratory is
 * called and its answer afterwards, so an interrupted send stays `sent` without an answer and can be repeated.
 */
export const sendLabOrder = (c: ClinicianPrincipal, orderId: string) =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    const gateway = yield* LabGateway;
    const attempt = yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const order = yield* findOrder(c, orderId);
        const cancelling = order.status === "cancelled";
        if ((cancelling ? order.cancellationStatus : order.deliveryStatus) === "acknowledged")
          return { settled: yield* tracked(order) };
        if (cancelling && order.cancellationStatus === null)
          return yield* conflict("This order was cancelled before it was sent.");
        if (!cancelling && order.status !== "placed")
          return yield* conflict(`This order is ${order.status} and cannot be sent`);
        if (!cancelling && order.flag !== null)
          return yield* conflict("This order's visit was cancelled or retracted, so it cannot be sent.");
        if (!gateway) return yield* conflict("No laboratory is connected to this clinic.");
        // Another laboratory would not recognise the order and could run it a second time.
        if (order.destination !== null && order.destination !== gateway.destination)
          return yield* conflict(`This order was already sent to ${order.destination}.`);
        const message = order.message ?? (yield* orderMessage(order));
        const at = yield* nowIso;
        const next: LabOrderRow = cancelling
          ? {
              ...order,
              cancellationAttempts: order.cancellationAttempts + 1,
              cancellationAt: at,
              cancellationError: null,
            }
          : {
              ...order,
              message,
              // A retry repeats the first message, but a label corrected since then stays on the order.
              labels: order.message ? order.labels : message.sensitivity,
              destination: gateway.destination,
              deliveryStatus: "sent",
              deliveryAttempts: order.deliveryAttempts + 1,
              deliveryAt: at,
              deliveryError: null,
            };
        yield* updateLabOrder(next);
        yield* auditOrder(c, "lab-order-sent", next, at, { destination: gateway.destination, cancelling });
        return {
          cancelling,
          call: cancelling ? gateway.cancel({ orderId: order.id, clinicId: c.organizationId }) : gateway.place(message),
        };
      }),
    );
    if ("settled" in attempt) return attempt.settled;
    const { call, cancelling } = attempt;
    const error = yield* call.pipe(
      Effect.as(null),
      Effect.catch((e) => Effect.succeed(e.message.slice(0, 500))),
      Effect.catchDefect((defect) =>
        Effect.as(Effect.logError("laboratory connection failed", defect), "The laboratory connection failed."),
      ),
    );
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        // The order may have been cancelled or flagged meanwhile; only the answer is recorded here.
        const order = yield* findOrder(c, orderId);
        const at = yield* nowIso;
        // An acknowledgement from an overlapping attempt stands.
        if ((cancelling ? order.cancellationStatus : order.deliveryStatus) === "acknowledged")
          return yield* tracked(order);
        const next: LabOrderRow = cancelling
          ? {
              ...order,
              cancellationStatus: error === null ? "acknowledged" : "pending",
              cancellationAt: at,
              cancellationError: error,
            }
          : {
              ...order,
              deliveryStatus: error === null ? "acknowledged" : "failed",
              deliveryAt: at,
              deliveryError: error,
            };
        yield* updateLabOrder(next);
        yield* auditOrder(c, "lab-order-answered", next, at, { cancelling, acknowledged: error === null });
        return yield* tracked(next);
      }),
    );
  });

/** The printed form of a placed order, with the patient's details as they stand now. */
export const issueLabRequisition = (c: ClinicianPrincipal, orderId: string) =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const order = yield* findOrder(c, orderId);
        if (order.status !== "placed")
          return yield* conflict(`This order is ${order.status}, so it has no requisition to issue`);
        if (order.flag !== null)
          return yield* conflict("This order's visit was cancelled or retracted, so it has no requisition to issue.");
        const { clinic, patient, test, instructions, diagnoses, sensitivity, authorizedBy, authorizedAt } =
          yield* orderMessage(order);
        const owner = (yield* getStaff(c.organizationId, [order.ownerId])).get(order.ownerId);
        const issuedAt = yield* nowIso;
        const next: LabOrderRow = { ...order, labels: sensitivity, requisitionIssuedAt: issuedAt };
        yield* updateLabOrder(next);
        yield* auditOrder(c, "lab-requisition-issued", next, issuedAt);
        const requisition: LabRequisition = {
          orderId: order.id,
          issuedAt,
          clinic: clinic.name,
          laboratory: order.destination,
          patient,
          test,
          instructions,
          diagnoses,
          labels: sensitivity,
          authorizedBy,
          authorizedAt,
          owner: owner?.displayName ?? order.ownerId,
          expectedBy: order.expectedBy,
        };
        return requisition;
      }),
    );
  });

/** Records how a flagged order was settled with the laboratory. Cancelling it stays a separate decision. */
export const reconcileLabOrder = (c: ClinicianPrincipal, orderId: string, input: LabOrderReconciliationInput) =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const order = yield* findOrder(c, orderId);
        const note = input.note ?? null;
        if (order.flag === null) return yield* conflict("This order has no flag to settle.");
        if (order.flaggedAt !== input.flaggedAt)
          return yield* conflict("This order was flagged again. Review the new flag before settling it.");
        if (order.reconciledAt !== null) {
          const repeated =
            order.reconciledBy === c.clinicianId &&
            order.reconciliationOutcome === input.outcome &&
            order.reconciliationNote === note;
          return repeated ? yield* tracked(order) : yield* conflict("This flag was already settled.");
        }
        const at = yield* nowIso;
        const next: LabOrderRow = {
          ...order,
          reconciledBy: c.clinicianId,
          reconciledAt: at,
          reconciliationOutcome: input.outcome,
          reconciliationNote: note,
        };
        yield* updateLabOrder(next);
        yield* auditOrder(c, "lab-order-reconciled", next, at, { reason: order.flag, outcome: input.outcome, note });
        return yield* tracked(next);
      }),
    );
  });
