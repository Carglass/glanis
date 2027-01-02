import type {
  ClinicianPrincipal,
  ExternalReport,
  HeldReport,
  ReportAttachment,
  ReportHoldReason,
  ReportSourceInput,
  ReportSourcePrincipal,
} from "@glanis/api-contract";
import {
  type AuditActor,
  Crypto,
  canonicalBytes,
  contentHash,
  contentIssues,
  type Digest,
  hashCanonical,
  isCritical,
  isExternalAuthor,
  labelsAtSignOff,
  newId,
  type OrganizationId,
  type RecordContent,
  RecordId,
  type RecordVersionHeader,
  suggestLabels,
  TAXONOMY_VERSION,
  VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import { conflict, invalid, notFound, unauthorized } from "../errors";
import { appendAudit } from "../repos/audit";
import { getEncounter, getStaff } from "../repos/encounters";
import {
  getReport,
  getReportContent,
  getReportFiledAs,
  insertExternalReport,
  insertReportDecision,
  insertReportSource,
  listDeliveries,
  listHeldReports,
  listReportSources,
  lockReportSource,
  matchPatient,
  type ReportRow,
  reportSourceByTokenHash,
  revokeReportSource,
} from "../repos/external-reports";
import { recordsInFeed } from "../repos/feed";
import { getLabOrder, type LabOrderRow, updateLabOrder } from "../repos/lab-orders";
import {
  chainHeads,
  insertVersion,
  listRecordVersions,
  signingTime,
  type UnsignedRecordVersion,
} from "../repos/records";
import { deleteUnreleased, listUnreleased } from "../repos/unreleased-versions";
import { hashSecret, randomToken } from "../tokens";
import { actorOf, NodeIdentity, nowIso, orgRead, orgTransaction } from "./context";
import { staffRef } from "./encounters/views";
import { flagOutdatedNote } from "./follow-ups";
import { labOrderLabels } from "./lab-orders";
import { signAsOrganization } from "./org-keys";
import { feedOrHold } from "./result-release";
import {
  criticalDueAt,
  isIncomplete,
  openReview,
  reportStatusOf,
  settleOrder,
  standingVersions,
} from "./result-reviews";
import { requireCurrentActor } from "./staff-authority";

/**
 * Reports from outside the clinic. A registered source delivers a report that some laboratory wrote. The clinic
 * keeps the report as received and files it under that laboratory's name, so nothing suggests that a clinician
 * here wrote or reviewed it. It is filed by itself only if its origin, patient and order are all certain. Anything
 * else is held, reaching neither the chart nor the patient, until a physician attaches or rejects it.
 *
 * Later versions of a report extend the same record, so the chart keeps what each of them replaced.
 */

export const authenticateReportSource = (token: string | undefined) =>
  Effect.gen(function* () {
    if (!token) return yield* unauthorized();
    const source = yield* reportSourceByTokenHash(hashSecret(yield* Crypto, token));
    if (!source) return yield* unauthorized("Unknown or revoked report source");
    return { organizationId: source.organizationId, sourceId: source.id };
  });

/** Names match if they have the same parts in any order, whatever their case, accents or punctuation. */
const nameParts = (name: string) =>
  name
    .normalize("NFKD")
    // Apostrophes and accents only: in other scripts a combining mark can be a vowel.
    .replace(/[\u0300-\u036f'’‘ʼ`]/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((part) => part !== "")
    .sort()
    .join(" ");

/** The version of this report that is on a chart now, and its order. Only one record at a time stands for a report. */
const currentFiling = (organizationId: string, deliveries: readonly ReportRow[]) =>
  Effect.gen(function* () {
    const [version] = yield* standingVersions(
      organizationId,
      deliveries.flatMap((d) => d.recordId ?? []),
    );
    if (!version) return;
    const { versionId } = version.header.body;
    return { version, orderId: deliveries.find((d) => d.versionId === versionId)?.orderId };
  });

const msIssuedAfter = (report: ExternalReport, { header }: UnsignedRecordVersion) =>
  Date.parse(report.issuedAt) - Date.parse(header.body.authoredAt);

/**
 * Whether two versions of a report name the same patient and order. A cancellation that names them as a filed version
 * did is about the same result, also when a physician had to match that report by hand.
 */
const namesSame = (a: ExternalReport, b: ExternalReport) => {
  const names = ({ patient, orderId }: ExternalReport) =>
    [patient.mrn.trim(), patient.birthDate, nameParts(patient.displayName), orderId?.trim() ?? ""]
      .join("\n")
      .toLowerCase();
  return names(a) === names(b);
};

/** Whether a cancellation is about this patient, or about nobody the clinic knows: it may repeat a wrong number. */
const concerns = (organizationId: string, { patient }: ExternalReport, subject: string) =>
  Effect.map(matchPatient(organizationId, patient), (found) => found === undefined || found.subject === subject);

/**
 * Whether the laboratory cancelled this patient's result in one of these deliveries, no earlier than `issuedAt`. One
 * that a physician rejected does not count.
 */
const cancelledSince = (
  organizationId: string,
  { issuedAt }: ExternalReport,
  subject: string,
  deliveries: readonly ReportRow[],
) =>
  Effect.gen(function* () {
    for (const { id, status, held, versionId } of deliveries) {
      if (status !== "cancelled" || (!held && versionId === null)) continue;
      const other = yield* getReportContent(organizationId, id);
      if (!other || Date.parse(other.issuedAt) < Date.parse(issuedAt)) continue;
      if (yield* concerns(organizationId, other, subject)) return true;
    }
    return false;
  });

/** Whether a cancellation withdraws the filed version, and no later one of the same result came first. */
const withdraws = (
  organizationId: string,
  report: ExternalReport,
  filed: UnsignedRecordVersion,
  deliveries: readonly ReportRow[],
) =>
  Effect.gen(function* () {
    const { subject } = filed.header.body;
    if (reportStatusOf(filed) === "cancelled" || msIssuedAfter(report, filed) <= 0) return false;
    if (!(yield* concerns(organizationId, report, subject))) return false;
    return !(yield* cancelledSince(organizationId, report, subject, deliveries));
  });

export const deliverReport = (p: ReportSourcePrincipal, report: ExternalReport) =>
  orgTransaction(
    p.organizationId,
    Effect.gen(function* () {
      const org = p.organizationId;
      const crypto = yield* Crypto;
      const source = yield* lockReportSource(org, p.sourceId);
      if (!source || source.revokedAt !== null) return yield* unauthorized("Unknown or revoked report source");
      const issues: string[] = contentIssues("results", report.result);
      if (report.status !== "cancelled" && report.result.observations.length === 0) issues.push("no-observations");
      if (issues.length > 0) return yield* invalid("The report's content is inconsistent", { issues });

      const hash = hashCanonical(crypto, report);
      const earlier = yield* listDeliveries(org, source.id, report.author.organization, report.reportId);
      const repeated = earlier.find((r) => r.reportHash === hash);
      if (repeated) return { id: repeated.id, receivedAt: repeated.receivedAt };

      const reasons = new Set<ReportHoldReason>();
      if (!source.authors.includes(report.author.organization)) reasons.add("unknown-author");
      const patient = yield* matchPatient(org, report.patient);
      if (!patient) reasons.add("patient-not-matched");
      else if (nameParts(patient.displayName) !== nameParts(report.patient.displayName))
        reasons.add("patient-name-differs");

      const current = yield* currentFiling(org, earlier);
      const orderId = report.orderId?.trim().toLowerCase() ?? null;
      const order = orderId === null ? undefined : yield* getLabOrder(org, orderId);
      const { code } = report.result;
      if (
        !order ||
        order.status === "draft" ||
        (patient && order.subject !== patient.subject) ||
        order.code.system !== code.system ||
        order.code.code !== code.code ||
        (order.destination !== null && order.destination !== report.author.organization)
      )
        reasons.add("order-not-matched");
      else if (order.status === "cancelled") reasons.add("order-cancelled");
      else if (order.flag !== null) reasons.add("order-flagged");
      // While its own report is partial or cancelled, only another report can have completed the order.
      else if (order.status !== "placed" && (!current || isIncomplete(current.version)))
        reasons.add("order-already-resulted");

      if (report.status === "cancelled") reasons.add("cancelled-by-laboratory");
      if (earlier.length > 0) {
        const replaces =
          current !== undefined &&
          current.version.header.body.subject === patient?.subject &&
          current.orderId === order?.id &&
          !earlier.some((r) => r.held) &&
          msIssuedAfter(report, current.version) > 0 &&
          (reportStatusOf(current.version) === "partial" || report.status === "corrected") &&
          !(yield* cancelledSince(org, report, current.version.header.body.subject, earlier));
        if (!replaces) reasons.add("report-changed");
      } else if (report.status === "corrected") reasons.add("earlier-report-missing");

      // A cancellation of what is on the chart shows there at once if it is certain which result it is about.
      let filedOrder = reasons.size === 0 ? order : undefined;
      if (report.status === "cancelled" && current?.orderId && msIssuedAfter(report, current.version) > 0) {
        for (const { id, held, recordId } of earlier) {
          if (held || recordId !== current.version.header.body.recordId) continue;
          const filedReport = yield* getReportContent(org, id);
          if (!filedReport || !namesSame(report, filedReport)) continue;
          filedOrder = yield* getLabOrder(org, current.orderId);
          reasons.clear();
          break;
        }
      }
      const at = yield* nowIso;
      const id = newId();
      const filed = !filedOrder
        ? null
        : // The laboratory only repeats itself: nothing changed for the patient or for who reviewed it.
          report.status === "cancelled" && current && reportStatusOf(current.version) === "cancelled"
          ? current.version.header.body
          : yield* fileReport(
              org,
              source,
              { report, hash, order: filedOrder, previous: current?.version, receivedAt: at },
              at,
              { kind: "system", id: source.id },
            );
      yield* insertExternalReport(org, {
        id,
        sourceId: source.id,
        reportId: report.reportId,
        authorOrganization: report.author.organization,
        bytes: canonicalBytes(report),
        hash,
        receivedAt: at,
        status: report.status,
        orderId: filedOrder?.id ?? orderId,
        versionId: filed?.versionId ?? null,
        holdReasons: [...reasons],
      });
      // Otherwise the chart keeps the result until a physician decides, but they must look at it again.
      if (
        !filed &&
        report.status === "cancelled" &&
        current?.orderId &&
        (yield* withdraws(org, report, current.version, earlier))
      ) {
        yield* openReview(org, current.version.header.body, {
          orderId: current.orderId,
          reason: "cancelled",
          contents: [current.version.content],
          receivedAt: at,
          at,
        });
        const withdrawn = yield* getLabOrder(org, current.orderId);
        if (withdrawn) yield* settleOrder(withdrawn);
      }
      if (!filed)
        yield* appendAudit(org, {
          type: "report-held",
          at,
          actor: { kind: "system", id: source.id },
          subject: null,
          details: { externalReportId: id, reasons: [...reasons] },
        });
      return { id, receivedAt: at };
    }),
  );

/**
 * What a cancellation withdraws. If the patient has an earlier version and a hold keeps the later ones back, it is what
 * they have: they must learn that it no longer stands, and not see the held values. Those are then never released.
 */
const withdrawnContent = (organizationId: string, previous: UnsignedRecordVersion) =>
  Effect.gen(function* () {
    const { recordId, subject, versionId } = previous.header.body;
    if (!(yield* recordsInFeed(organizationId, subject, [recordId])).has(recordId)) return previous.content;
    const held = new Set((yield* listUnreleased(organizationId, { recordId })).map((u) => u.versionId));
    if (held.size === 0) return previous.content;
    const versions = new Map(
      (yield* listRecordVersions(organizationId, recordId)).map((v) => [v.header.body.versionId, v]),
    );
    let known = versions.get(versionId);
    while (known && held.has(known.header.body.versionId))
      known = versions.get(known.header.body.previousVersionId ?? known.header.body.versionId);
    yield* deleteUnreleased(organizationId, { recordId });
    return known?.content;
  });

/**
 * Files a report for an order as a record version by its external author, then feeds or holds it like any result.
 * It opens a review. A complete report moves the order to `resulted`, also one that was reviewed. A cancellation
 * files the withdrawn result again, marked as cancelled, and its order waits for a result again.
 */
const fileReport = (
  organizationId: OrganizationId,
  source: { readonly id: string; readonly name: string },
  {
    report,
    hash,
    order,
    previous,
    receivedAt,
  }: {
    readonly report: ExternalReport;
    readonly hash: Digest;
    readonly order: LabOrderRow;
    /** The version this one replaces. */
    readonly previous: UnsignedRecordVersion | undefined;
    readonly receivedAt: string;
  },
  at: string,
  actor: AuditActor,
) =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    const { nodeId } = yield* NodeIdentity;
    const { status } = report;
    // The laboratory gives no result when it cancels one, so the new version repeats what it withdrew.
    const content: RecordContent | undefined =
      status === "cancelled" ? previous && (yield* withdrawnContent(organizationId, previous)) : report.result;
    if (!content) return yield* Effect.die(new Error("a cancellation needs the result it withdraws"));
    const visit = yield* getEncounter(organizationId, order.encounterId);
    if (!visit) return yield* Effect.die(new Error("a laboratory order has no visit"));
    // Laboratories often state no sensitivity, so a result is at least as sensitive as its order is now, and the codes
    // add what they suggest. A label always stays, also when a later version of the report leaves it out.
    const codings = [content.code, ...(content.observations ?? []).flatMap((o) => [o.code, o.valueCode])];
    const labels = [
      ...(previous?.header.body.labels ?? []),
      ...labOrderLabels(order, visit.documentation),
      ...(report.sensitivity ?? []),
      ...suggestLabels(codings).map((s) => s.label),
    ];
    const body: RecordVersionHeader = {
      type: "record-version",
      recordId: previous?.header.body.recordId ?? RecordId.make(newId()),
      versionId: VersionId.make(newId()),
      previousVersionId: previous?.header.body.versionId ?? null,
      organizationId,
      nodeId,
      subject: order.subject,
      author: {
        kind: "external",
        ...report.author,
        source: { id: source.id, name: source.name },
        reportId: report.reportId,
        status,
        reportHash: hash,
      },
      authoredAt: report.issuedAt,
      signedOffAt: signingTime(at, previous),
      category: "results",
      labels: labelsAtSignOff("results", [...new Set(labels)]),
      taxonomyVersion: TAXONOMY_VERSION,
      contentHash: contentHash(crypto, content),
    };
    yield* insertVersion({ header: yield* signAsOrganization(organizationId, body), content });
    yield* feedOrHold(
      organizationId,
      order.subject,
      [{ ...body, orderId: order.id, cancels: status === "cancelled" }],
      at,
    );
    yield* openReview(organizationId, body, {
      orderId: order.id,
      reason: status === "corrected" || status === "cancelled" ? status : "reported",
      contents: [content, ...(previous ? [previous.content] : [])],
      receivedAt,
      at,
    });
    if (status === "cancelled") yield* settleOrder(order);
    else if (status !== "partial" && order.status !== "cancelled")
      yield* updateLabOrder({ ...order, status: "resulted" });
    yield* appendAudit(organizationId, {
      type: "report-filed",
      at,
      actor,
      subject: order.subject,
      details: {
        recordId: body.recordId,
        versionId: body.versionId,
        category: body.category,
        previousVersionId: body.previousVersionId,
        orderId: order.id,
      },
    });
    return body;
  });

/** Held reports name no patient and no content, only whether it is critical. Each shows who chases the order it names. */
const heldViews = (organizationId: string, reports: readonly ReportRow[]) =>
  Effect.gen(function* () {
    const owners = new Map<string, LabOrderRow["ownerId"]>();
    for (const orderId of new Set(reports.flatMap((r) => r.orderId ?? []))) {
      const order = yield* getLabOrder(organizationId, orderId);
      if (order) owners.set(orderId, order.ownerId);
    }
    const staff = yield* getStaff(organizationId, [...new Set(owners.values())]);
    const due = new Map<string, string>();
    for (const { id, receivedAt } of reports) {
      const content = yield* getReportContent(organizationId, id);
      if (content && isCritical(content.result)) due.set(id, yield* criticalDueAt(organizationId, receivedAt));
    }
    return reports.map((r): HeldReport => ({
      id: r.id,
      sourceName: r.sourceName,
      authorOrganization: r.authorOrganization,
      reportId: r.reportId,
      status: r.status,
      orderId: r.orderId,
      owner: r.orderId === null ? null : staffRef(staff, owners.get(r.orderId) ?? null),
      receivedAt: r.receivedAt,
      dueAt: due.get(r.id) ?? null,
      reasons: r.reasons,
    }));
  });

export const heldReports = (c: ClinicianPrincipal) =>
  orgRead(
    c.organizationId,
    Effect.gen(function* () {
      return { reports: yield* heldViews(c.organizationId, yield* listHeldReports(c.organizationId)) };
    }),
  );

const findHeld = (c: ClinicianPrincipal, id: string) =>
  Effect.gen(function* () {
    const held = yield* getReport(c.organizationId, id);
    const report = yield* getReportContent(c.organizationId, id);
    if (!held || !report) return yield* notFound("Held report");
    if (!held.held) return yield* conflict("This report is no longer held.");
    return { held, report };
  });

/** Shows whom the report is about and what it says, so reading it is audited. */
export const heldReport = (c: ClinicianPrincipal, id: string) =>
  orgTransaction(
    c.organizationId,
    Effect.gen(function* () {
      yield* requireCurrentActor(c);
      const { held, report } = yield* findHeld(c, id);
      yield* appendAudit(c.organizationId, {
        type: "held-report-viewed",
        at: yield* nowIso,
        actor: actorOf(c),
        subject: null,
        details: { externalReportId: id },
      });
      const [view] = yield* heldViews(c.organizationId, [held]);
      return { ...(view as HeldReport), report };
    }),
  );

/** Records the decision on a held report. Its audit event names no patient, because the note may be about another. */
const decide = (
  c: ClinicianPrincipal,
  held: ReportRow,
  decision: "attached" | "rejected",
  note: string,
  at: string,
  filedAs: { readonly orderId?: string; readonly versionId?: string } = {},
) =>
  Effect.gen(function* () {
    yield* insertReportDecision(c.organizationId, {
      reportId: held.id,
      decision,
      ...filedAs,
      by: c.clinicianId,
      at,
      note,
    });
    yield* appendAudit(c.organizationId, {
      type: "report-resolved",
      at,
      actor: actorOf(c),
      subject: null,
      details: { externalReportId: held.id, decision, ...filedAs, reasons: held.reasons, note },
    });
  });

/** Files a held report on the chart of the patient and for the order that a physician names. */
export const attachHeldReport = (c: ClinicianPrincipal, id: string, { subject, orderId, note }: ReportAttachment) =>
  orgTransaction(
    c.organizationId,
    Effect.gen(function* () {
      const org = c.organizationId;
      yield* requireCurrentActor(c);
      const { held, report } = yield* findHeld(c, id);
      const order = yield* getLabOrder(org, orderId);
      if (!order) return yield* notFound("Laboratory order");
      if (order.subject !== subject) return yield* conflict("This order is not for that patient.");
      if (order.status === "draft") return yield* conflict("This order was never placed.");
      if (order.flag === "retracted-wrong-patient")
        return yield* conflict("This order was retracted as another patient's. Attach the report to the right one.");

      const earlier = yield* listDeliveries(org, held.sourceId, held.authorOrganization, held.reportId);
      const current = yield* currentFiling(org, earlier);
      if (current && (current.version.header.body.subject !== subject || current.orderId !== orderId))
        return yield* conflict("This report is already filed for another order. Retract that entry first.");
      if (report.status === "cancelled" && !current)
        return yield* conflict("The laboratory gave no result to file. Settle the order, then reject this report.");
      // Filing a result that its laboratory has withdrawn would send it to the patient as if it stood.
      const unsettled = earlier.filter((other) => other.held);
      if (report.status !== "cancelled" && (yield* cancelledSince(org, report, subject, unsettled)))
        return yield* conflict("The laboratory has since cancelled this report. Settle that cancellation first.");
      if (
        current &&
        (msIssuedAfter(report, current.version) < 0 ||
          (report.status === "partial" && reportStatusOf(current.version) !== "partial"))
      )
        return yield* conflict("The chart already has a later version of this report.");

      const at = yield* nowIso;
      if (report.status === "cancelled" && current && reportStatusOf(current.version) === "cancelled") {
        const { recordId, versionId } = current.version.header.body;
        yield* decide(c, held, "attached", note, at, { orderId, versionId });
        return { recordId, versionId };
      }
      const { recordId, versionId } = yield* fileReport(
        org,
        { id: held.sourceId, name: held.sourceName },
        { report, hash: held.reportHash, order, previous: current?.version, receivedAt: held.receivedAt },
        at,
        actorOf(c),
      );
      yield* decide(c, held, "attached", note, at, { orderId, versionId });
      return { recordId, versionId };
    }),
  );

export const rejectHeldReport = (c: ClinicianPrincipal, id: string, note: string) =>
  orgTransaction(
    c.organizationId,
    Effect.gen(function* () {
      yield* requireCurrentActor(c);
      const { held } = yield* findHeld(c, id);
      yield* decide(c, held, "rejected", note, yield* nowIso);
      return { id };
    }),
  );

/**
 * After a retraction: if the record was an outside report, that report waits for a decision again, and its order
 * waits for a result unless another complete report stands. Otherwise a misfiled result would be lost.
 */
export const returnWithdrawnReport = (c: ClinicianPrincipal, recordId: string, at: string) =>
  Effect.gen(function* () {
    const org = c.organizationId;
    const [head] = chainHeads(yield* listRecordVersions(org, recordId));
    if (!head || !isExternalAuthor(head.header.body.author)) return;
    // Retracting a version that was already replaced leaves the current one standing.
    if ((yield* standingVersions(org, [recordId])).length > 0) return;
    yield* flagOutdatedNote(org, head.header.body.subject, head.header.body.recordId, at);
    const report = yield* getReportFiledAs(org, head.header.body.versionId);
    if (!report) return;
    yield* insertReportDecision(org, {
      reportId: report.id,
      decision: "withdrawn",
      ...(report.orderId === null ? {} : { orderId: report.orderId }),
      by: c.clinicianId,
      at,
    });
    yield* appendAudit(org, {
      type: "report-held",
      at,
      actor: actorOf(c),
      subject: null,
      details: { externalReportId: report.id, reasons: ["filing-withdrawn"] },
    });
    const order = report.orderId === null ? undefined : yield* getLabOrder(org, report.orderId);
    if (order) yield* settleOrder(order);
  });

export const reportSources = (c: ClinicianPrincipal) =>
  orgRead(
    c.organizationId,
    Effect.map(listReportSources(c.organizationId), (sources) => ({ sources })),
  );

export const addReportSource = (c: ClinicianPrincipal, input: ReportSourceInput) =>
  orgTransaction(
    c.organizationId,
    Effect.gen(function* () {
      yield* requireCurrentActor(c);
      const crypto = yield* Crypto;
      const token = randomToken(crypto);
      const at = yield* nowIso;
      const source = { id: newId(), name: input.name, authors: input.authors };
      yield* insertReportSource(c.organizationId, { ...source, tokenHash: hashSecret(crypto, token), createdAt: at });
      yield* appendAudit(c.organizationId, {
        type: "report-source-added",
        at,
        actor: actorOf(c),
        subject: null,
        details: source,
      });
      return { source: { ...source, revokedAt: null }, token };
    }),
  );

export const endReportSource = (c: ClinicianPrincipal, id: string) =>
  orgTransaction(
    c.organizationId,
    Effect.gen(function* () {
      yield* requireCurrentActor(c);
      const source = yield* lockReportSource(c.organizationId, id);
      if (!source) return yield* notFound("Report source");
      if (source.revokedAt !== null) return source;
      const at = yield* nowIso;
      yield* revokeReportSource(c.organizationId, id, at);
      yield* appendAudit(c.organizationId, {
        type: "report-source-revoked",
        at,
        actor: actorOf(c),
        subject: null,
        details: { id },
      });
      return { ...source, revokedAt: at };
    }),
  );
