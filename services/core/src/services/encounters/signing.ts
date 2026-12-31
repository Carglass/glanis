import type { Conflict, Forbidden, Invalid, NotFound, SignedEncounter, SignValidation } from "@glanis/api-contract";
import type { VersionId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import type { SqlError } from "effect/sql/SqlError";
import type { OrgSignerError } from "../../crypto/org-signer";
import { conflict, invalid, notFound } from "../../errors";
import { appendAudit } from "../../repos/audit";
import { getClinicalSettings } from "../../repos/clinical-settings";
import { type EncounterRow, getEncounter, isMisfiled, updateEncounter } from "../../repos/encounters";
import { listVisitLabOrders, updateLabOrder } from "../../repos/lab-orders";
import { chartRecord } from "../clinical";
import { type ClinicianPrincipal, nowIso, orgRead, orgTransaction } from "../context";
import { requireCurrentActor } from "../staff-authority";
import { recordState } from "./chart";
import {
  actorOf,
  CLINICAL,
  isOpen,
  PHYSICIAN,
  requireRole,
  type Services,
  type SigningServices,
  stale,
} from "./context";
import { publishBatch } from "./publication";
import { planSignOff } from "./sign-off-plan";
import { changedReferences, chartReferences, inspectSources } from "./sources";
import { resolveTemplate } from "./templates";
import { encounterView } from "./views";

export const validateEncounter = (
  c: ClinicianPrincipal,
  encounterId: string,
): Effect.Effect<SignValidation, Forbidden | NotFound | SqlError, Services> =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    return yield* orgRead(
      c.organizationId,
      Effect.gen(function* () {
        const row = yield* getEncounter(c.organizationId, encounterId);
        if (!row) return yield* notFound("Encounter");
        if (yield* isMisfiled(row)) return yield* notFound("Visit retracted as wrong patient");
        const state = yield* recordState(row.organizationId, row.subject);
        if (inspectSources(row, state).blocked) return { ok: false, missing: ["withdrawn-source"] };
        const units = (yield* getClinicalSettings(c.organizationId)).unitSystem;
        const { missing } = planSignOff(row, yield* resolveTemplate(row), state, {
          units,
          signer: c.displayName,
          labOrders: yield* listVisitLabOrders(c.organizationId, row.id),
        });
        for (const ref of changedReferences(row, state)) missing.push(`chart:${ref.recordId}`);
        return { ok: missing.length === 0, missing };
      }),
    );
  });

/**
 * Signs the encounter: in one transaction the note is locked and every structured output is
 * published as a signed record version into the patient's longitudinal record and feed.
 */
export const signEncounter = (
  c: ClinicianPrincipal,
  encounterId: string,
  expectedRevision: number,
  reviewedVersions: readonly VersionId[] = [],
): Effect.Effect<
  SignedEncounter,
  Forbidden | NotFound | Conflict | Invalid | SqlError | OrgSignerError,
  SigningServices
> =>
  Effect.gen(function* () {
    yield* requireRole(c, PHYSICIAN);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const row = yield* getEncounter(c.organizationId, encounterId, { lock: true });
        if (!row) return yield* notFound("Encounter");
        if (row.status === "signed") return yield* conflict("This encounter is already signed");
        if (!isOpen(row)) return yield* conflict(`This encounter is ${row.status} and cannot be signed`);
        if (row.revision !== expectedRevision) return yield* stale();
        const state = yield* recordState(row.organizationId, row.subject);
        if (inspectSources(row, state).blocked)
          return yield* invalid("Start a clean note after a source was withdrawn.", { missing: ["withdrawn-source"] });
        if (changedReferences(row, state).length)
          return yield* conflict("Chart entry changed. Refresh and review the visit before signing.");
        const units = (yield* getClinicalSettings(c.organizationId)).unitSystem;
        const labOrders = yield* listVisitLabOrders(c.organizationId, row.id);
        const { missing, pubs } = planSignOff(row, yield* resolveTemplate(row), state, {
          units,
          signer: c.displayName,
          labOrders,
        });
        if (missing.length > 0) return yield* invalid("This encounter is not ready to sign", { missing });
        const at = yield* nowIso;
        const reviewed = new Set(reviewedVersions);
        if (chartReferences(row).some((r) => !reviewed.has(r.versionId)))
          return yield* conflict("Review the current chart entries before signing.");
        const published = yield* publishBatch(c, row.subject, pubs, row.startedAt ?? row.arrivedAt, at);
        for (const order of labOrders) {
          const signed = published.find((v) => v.content.order?.id === order.id)?.header.body;
          if (signed) yield* updateLabOrder({ ...order, versionId: signed.versionId, labels: signed.labels });
        }
        const next: EncounterRow = {
          ...row,
          status: "signed",
          documentation: { ...row.documentation, sourceLabels: published[0]?.header.body.labels ?? [] },
          signedAt: at,
          signedBy: c.clinicianId,
          signedByRole: c.role,
          publishedVersionIds: published.map((v) => v.header.body.versionId),
          revision: row.revision + 1,
          updatedAt: at,
        };
        yield* updateEncounter(next);
        yield* appendAudit(c.organizationId, {
          type: "encounter-signed",
          at,
          actor: actorOf(c),
          subject: row.subject,
          details: { encounterId: row.id, role: c.role, versionIds: next.publishedVersionIds },
        });
        return {
          encounter: yield* encounterView(next, { state, addenda: [] }),
          published: published.map(chartRecord),
        };
      }),
    );
  });
