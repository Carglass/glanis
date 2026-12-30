import type {
  ClinicianPrincipal,
  ExternalReport,
  ReportHoldReason,
  ReportSourceInput,
  ReportSourcePrincipal,
} from "@glanis/api-contract";
import {
  Crypto,
  canonicalBytes,
  contentHash,
  contentIssues,
  hashCanonical,
  labelsAtSignOff,
  newId,
  type RecordContent,
  RecordId,
  type RecordVersionHeader,
  type Subject,
  TAXONOMY_VERSION,
  unappliedSuggestions,
  VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import { invalid, notFound, unauthorized } from "../errors";
import { appendAudit } from "../repos/audit";
import {
  insertExternalReport,
  insertReportSource,
  listDeliveries,
  listHeldReports,
  listReportSources,
  lockReportSource,
  matchPatient,
  reportSourceByTokenHash,
  revokeReportSource,
} from "../repos/external-reports";
import { insertVersion } from "../repos/records";
import { hashSecret, randomToken } from "../tokens";
import { actorOf, NodeIdentity, nowIso, orgRead, orgTransaction } from "./context";
import { signAsOrganization } from "./org-keys";
import { feedOrHold } from "./result-release";
import { requireCurrentActor } from "./staff-authority";

/**
 * Reports from outside the clinic. A registered source delivers a report that some laboratory wrote. The clinic
 * keeps the report as received and files it under that laboratory's name, so nothing suggests that a clinician
 * here wrote or reviewed it. Whatever leaves its origin, patient or sensitivity uncertain is held for
 * reconciliation and reaches neither the chart nor the patient.
 */

export const authenticateReportSource = (token: string | undefined) =>
  Effect.gen(function* () {
    if (!token) return yield* unauthorized();
    const source = yield* reportSourceByTokenHash(hashSecret(yield* Crypto, token));
    if (!source) return yield* unauthorized("Unknown or revoked report source");
    return { organizationId: source.organizationId, sourceId: source.id };
  });

export const deliverReport = (p: ReportSourcePrincipal, report: ExternalReport) =>
  orgTransaction(
    p.organizationId,
    Effect.gen(function* () {
      const crypto = yield* Crypto;
      const source = yield* lockReportSource(p.organizationId, p.sourceId);
      if (!source || source.revokedAt !== null) return yield* unauthorized("Unknown or revoked report source");
      const content: RecordContent = report.result;
      const issues = contentIssues("results", content);
      if (issues.length > 0) return yield* invalid("The report's content is inconsistent", { issues });

      const hash = hashCanonical(crypto, report);
      const earlier = yield* listDeliveries(p.organizationId, source.id, report.author.organization, report.reportId);
      const repeated = earlier.find((r) => r.reportHash === hash);
      if (repeated) return { id: repeated.id, receivedAt: repeated.receivedAt };

      const reasons: ReportHoldReason[] = [];
      if (!source.authors.includes(report.author.organization)) reasons.push("unknown-author");
      const subject = yield* matchPatient(p.organizationId, report.patient);
      if (!subject) reasons.push("patient-not-matched");
      const codings = [content.code, ...report.result.observations.flatMap((o) => [o.code, o.valueCode])];
      if (!report.sensitivity) reasons.push("sensitivity-not-stated");
      else if (unappliedSuggestions(codings, report.sensitivity).length > 0) reasons.push("sensitivity-disputed");
      if (earlier.length > 0) reasons.push("report-changed");

      const at = yield* nowIso;
      const id = newId();
      const versionId =
        subject && reasons.length === 0 ? yield* fileReport(p, source, report, content, hash, subject, at) : null;
      yield* insertExternalReport(p.organizationId, {
        id,
        sourceId: source.id,
        reportId: report.reportId,
        authorOrganization: report.author.organization,
        bytes: canonicalBytes(report),
        hash,
        receivedAt: at,
        versionId,
        holdReasons: reasons,
      });
      if (versionId === null)
        yield* appendAudit(p.organizationId, {
          type: "report-held",
          at,
          actor: { kind: "system", id: source.id },
          subject: null,
          details: { externalReportId: id, reasons },
        });
      return { id, receivedAt: at };
    }),
  );

/** Files a verified report as a record version by its external author, then feeds or holds it like any result. */
const fileReport = (
  { organizationId }: ReportSourcePrincipal,
  source: { readonly id: string; readonly name: string },
  report: ExternalReport,
  content: RecordContent,
  reportHash: RecordVersionHeader["contentHash"],
  subject: Subject,
  at: string,
) =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    const { nodeId } = yield* NodeIdentity;
    const body: RecordVersionHeader = {
      type: "record-version",
      recordId: RecordId.make(newId()),
      versionId: VersionId.make(newId()),
      previousVersionId: null,
      organizationId,
      nodeId,
      subject,
      author: {
        kind: "external",
        ...report.author,
        source: { id: source.id, name: source.name },
        reportId: report.reportId,
        reportHash,
      },
      authoredAt: report.issuedAt,
      signedOffAt: at,
      category: "results",
      labels: labelsAtSignOff("results", report.sensitivity ?? []),
      taxonomyVersion: TAXONOMY_VERSION,
      contentHash: contentHash(crypto, content),
    };
    yield* insertVersion({ header: yield* signAsOrganization(organizationId, body), content });
    yield* feedOrHold(organizationId, subject, [body], at);
    yield* appendAudit(organizationId, {
      type: "report-filed",
      at,
      actor: { kind: "system", id: source.id },
      subject,
      details: { recordId: body.recordId, versionId: body.versionId, category: body.category },
    });
    return body.versionId;
  });

export const heldReports = (c: ClinicianPrincipal) =>
  orgRead(
    c.organizationId,
    Effect.map(listHeldReports(c.organizationId), (reports) => ({ reports })),
  );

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
