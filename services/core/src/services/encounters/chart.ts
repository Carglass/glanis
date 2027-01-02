import {
  type ActiveRecord,
  type ClinicalSummary,
  type Forbidden,
  isQuotable,
  type NotFound,
  type RecordRetraction,
  Vitals,
  vitalsView,
} from "@glanis/api-contract";
import {
  type CategoryId,
  isAbnormal,
  isExternalAuthor,
  isNkaContent,
  type ObservationComponent,
  type RecordContent,
  type RecordId,
  type Subject,
  type VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql/SqlError";
import { notFound } from "../../errors";
import { appendAudit } from "../../repos/audit";
import { listGrants } from "../../repos/consent";
import { listStatusAssertions, type StoredStatusAssertion } from "../../repos/encounters";
import { getPatient } from "../../repos/patients";
import { batch } from "../../repos/query";
import { listReceivedHeaders } from "../../repos/received";
import { chainHeads, listVersions, type UnsignedRecordVersion } from "../../repos/records";
import { listUnreleased, type UnreleasedVersion } from "../../repos/unreleased-versions";
import { type ClinicianPrincipal, nowIso, orgTransaction } from "../context";
import { readableReceived } from "../received-access";
import { requireCurrentActor } from "../staff-authority";
import { actorOf, CLINICAL, requireRole, type Services } from "./context";

export interface RecordState {
  readonly versions: readonly UnsignedRecordVersion[];
  /** Current, non-retracted head of each record. */
  readonly active: Map<string, UnsignedRecordVersion>;
  readonly assertions: readonly StoredStatusAssertion[];
}

/** The records and versions these assertions withdraw. */
export const withdrawnBy = (assertions: readonly StoredStatusAssertion[]) => {
  const wrong = new Set<RecordId>();
  const erroneous = new Set<VersionId>();
  for (const {
    assertion: { body },
  } of assertions) {
    if (body.status === "retracted-wrong-patient") wrong.add(body.recordId);
    else erroneous.add(body.versionId);
  }
  return { wrong, erroneous };
};

export const stateOf = (
  versions: readonly UnsignedRecordVersion[],
  assertions: readonly StoredStatusAssertion[],
): RecordState => {
  const { wrong, erroneous } = withdrawnBy(assertions);
  const active = new Map<string, UnsignedRecordVersion>();
  for (const head of chainHeads(versions)) {
    const h = head.header.body;
    if (!wrong.has(h.recordId) && !erroneous.has(h.versionId)) active.set(h.recordId, head);
  }
  return { versions, active, assertions };
};

export const recordState = (org: string, subject: string) =>
  Effect.map(batch([listVersions(org, subject), listStatusAssertions(org, subject)]), ([versions, assertions]) =>
    stateOf(versions, assertions),
  );

/** Whether two contents interpret the same report version, or neither interprets one. */
export const sameInterpretation = (a: RecordContent, b: RecordContent) =>
  a.interprets?.recordId === b.interprets?.recordId && a.interprets?.versionId === b.interprets?.versionId;

export const isNka = (v: UnsignedRecordVersion) => isNkaContent(v.content);

/** Its laboratory cancelled it after reporting it. */
const isWithdrawn = ({ header: { body } }: UnsignedRecordVersion) =>
  isExternalAuthor(body.author) && body.author.status === "cancelled";

const activeRecord = (v: UnsignedRecordVersion, releaseAt?: string | null): ActiveRecord => {
  const { title, code, clinicalStatus, text, effectiveAt, onsetAt, allergy, medication, observations, imaging } =
    v.content;
  return {
    recordId: v.header.body.recordId,
    versionId: v.header.body.versionId,
    category: v.header.body.category,
    title,
    ...(code ? { code } : {}),
    ...(clinicalStatus ? { clinicalStatus } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(effectiveAt !== undefined ? { effectiveAt } : {}),
    ...(onsetAt !== undefined ? { onsetAt } : {}),
    ...(allergy ? { allergy } : {}),
    ...(medication ? { medication } : {}),
    ...(observations ? { observations } : {}),
    ...(imaging ? { imaging } : {}),
    ...(v.header.body.category === "results" ? { abnormal: isAbnormal(v.content) && !isWithdrawn(v) } : {}),
    ...(releaseAt === undefined ? {} : { releaseAt }),
    labels: v.header.body.labels,
    signedOffAt: v.header.body.signedOffAt,
    ...(isExternalAuthor(v.header.body.author) ? { reportedBy: v.header.body.author } : {}),
  };
};

export const retractionView = (a: StoredStatusAssertion): RecordRetraction => ({
  id: a.id,
  recordId: a.assertion.body.recordId,
  versionId: a.assertion.body.status === "entered-in-error" ? a.assertion.body.versionId : null,
  status: a.assertion.body.status,
  reason: a.reason,
  issuedAt: a.assertion.body.issuedAt,
});

export const isActiveStatus = (v: UnsignedRecordVersion) => (v.content.clinicalStatus ?? "active") === "active";

// LOINC codes of the vital signs captured at rooming.
const VITAL_CODES: Record<keyof Vitals | "bmi", { code: string; display: string; unit: string }> = {
  systolicMmHg: { code: "8480-6", display: "Systolic blood pressure", unit: "mm[Hg]" },
  diastolicMmHg: { code: "8462-4", display: "Diastolic blood pressure", unit: "mm[Hg]" },
  heartRateBpm: { code: "8867-4", display: "Heart rate", unit: "/min" },
  temperatureC: { code: "8310-5", display: "Body temperature", unit: "Cel" },
  respiratoryRate: { code: "9279-1", display: "Respiratory rate", unit: "/min" },
  spo2Pct: { code: "59408-5", display: "Oxygen saturation by pulse oximetry", unit: "%" },
  heightCm: { code: "8302-2", display: "Body height", unit: "cm" },
  weightKg: { code: "29463-7", display: "Body weight", unit: "kg" },
  bmi: { code: "39156-5", display: "Body mass index", unit: "kg/m2" },
};
const LOINC = "http://loinc.org";

export const vitalsComponents = (v: Vitals): ObservationComponent[] => {
  const view = vitalsView(v);
  return (Object.keys(VITAL_CODES) as (keyof typeof VITAL_CODES)[]).flatMap((k) => {
    const value = view[k];
    if (value === undefined || value === null) return [];
    const c = VITAL_CODES[k];
    return [{ code: { system: LOINC, code: c.code, display: c.display }, value, unit: c.unit }];
  });
};

const vitalsFromComponents = (components: readonly ObservationComponent[]): Vitals => {
  const out: Record<string, number> = {};
  for (const [key, def] of Object.entries(VITAL_CODES)) {
    if (key === "bmi") continue;
    const found = components.find((c) => c.code.system === LOINC && c.code.code === def.code);
    if (found) out[key] = found.value;
  }
  return out as Vitals;
};

export const validVitalCorrection = (components: readonly ObservationComponent[]): boolean => {
  const values = vitalsFromComponents(components);
  if (!Schema.is(Vitals)(values)) return false;
  const seen = new Set<string>();
  for (const { code, value, unit } of components) {
    const def = code.system === LOINC ? Object.values(VITAL_CODES).find((v) => v.code === code.code) : undefined;
    if (!def) continue;
    // Vitals are stored in their canonical UCUM unit; anything else would be read as that unit.
    if (unit !== def.unit) return false;
    if (seen.has(code.code)) return false;
    seen.add(code.code);
    if (code.code === VITAL_CODES.bmi.code && value !== vitalsView(values).bmi) return false;
  }
  return true;
};

/**
 * Results not yet in the patient's feed, by version: when each is due, or `null` while a physician holds it. One
 * past its date goes out with the patient's next sync and stays unreleased until then.
 */
export const heldUntil = (versions: readonly UnreleasedVersion[]): ReadonlyMap<string, string | null> =>
  new Map(versions.map((v) => [v.versionId, v.releaseAt]));

export const heldResults = (organizationId: string, subject: string) =>
  Effect.map(listUnreleased(organizationId, { subject }), heldUntil);

/**
 * The patient's current problems, medications, allergies, latest vitals and recent results. `held` maps an
 * unreleased version to when it releases. Smart text quotes and cites only what `isQuotable` allows.
 */
export const summarize = (
  state: RecordState,
  subject: Subject,
  held: ReadonlyMap<string, string | null> = new Map(),
): ClinicalSummary => {
  const heads = [...state.active.values()];
  const by = (category: CategoryId) =>
    heads
      .filter((v) => v.header.body.category === category)
      .sort((a, b) => b.header.body.signedOffAt.localeCompare(a.header.body.signedOffAt));
  const allergyHeads = by("allergies").filter(isActiveStatus);
  const allergies = allergyHeads.filter((v) => !isNka(v));
  const measured = (v: UnsignedRecordVersion) => {
    const date = v.content.effectiveAt;
    return date && Number.isFinite(Date.parse(date)) ? new Date(date).toISOString() : v.header.body.signedOffAt;
  };
  const vitals = by("vitals")
    .sort((a, b) => measured(b).localeCompare(measured(a)))
    .find((v) => {
      const values = vitalsFromComponents(v.content.components ?? []);
      return Object.keys(values).length > 0 && Schema.is(Vitals)(values);
    });
  const problems = by("conditions").filter(isActiveStatus);
  const medications = by("medications").filter(isActiveStatus);
  const recent = heads
    .filter((v) => v.header.body.category === "results" || v.header.body.category === "imaging")
    .sort((a, b) => measured(b).localeCompare(measured(a)))
    .slice(0, 10)
    .map((v) => ({ v, view: activeRecord(v, held.get(v.header.body.versionId)) }));
  const released = recent.filter((r) => isQuotable(r.view)).map((r) => r.v);
  const labels = (records: UnsignedRecordVersion[]) => [...new Set(records.flatMap((v) => v.header.body.labels))];
  return {
    subject,
    smartVersions: {
      ".problems": problems.map((v) => v.header.body.versionId),
      ".meds": medications.map((v) => v.header.body.versionId),
      ".allergies": (allergies.length ? allergies : allergyHeads).map((v) => v.header.body.versionId),
      ".results": released.map((v) => v.header.body.versionId),
      ".vitals": vitals ? [vitals.header.body.versionId] : [],
    },
    smartLabels: {
      ".problems": labels(problems),
      ".meds": labels(medications),
      ".allergies": labels(allergies.length ? allergies : allergyHeads),
      ".results": labels(released),
      ".vitals": vitals?.header.body.labels ?? [],
    },
    problems: problems.map((v) => activeRecord(v)),
    medications: medications.map((v) => activeRecord(v)),
    allergies: allergies.map((v) => activeRecord(v)),
    noKnownAllergies: allergies.length === 0 && allergyHeads.some(isNka),
    latestVitals: vitals
      ? {
          vitals: vitalsView(vitalsFromComponents(vitals.content.components ?? [])),
          recordedAt: measured(vitals),
        }
      : null,
    recentResults: recent.map((r) => r.view),
    retractions: state.assertions.map(retractionView),
  };
};

export const clinicalSummary = (
  c: ClinicianPrincipal,
  subject: string,
): Effect.Effect<ClinicalSummary, Forbidden | NotFound | SqlError, Services> =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const patient = yield* getPatient(c.organizationId, subject);
        if (!patient) return yield* notFound("Patient");
        const state = yield* recordState(c.organizationId, subject);
        const at = yield* nowIso;
        const held = yield* heldResults(c.organizationId, subject);
        yield* appendAudit(c.organizationId, {
          type: "chart-viewed",
          at,
          actor: actorOf(c),
          subject: patient.subject,
          details: {
            view: "clinical-summary",
            versionIds: [...state.active.values()].map((v) => v.header.body.versionId),
          },
        });
        const grants = yield* listGrants(c.organizationId, subject);
        const shared = yield* readableReceived(c, subject, at, {
          held: yield* listReceivedHeaders(c.organizationId, subject),
          grants,
          linked: patient.linked,
        });
        return {
          ...summarize(state, patient.subject, held),
          sharedAllergies: shared.some((r) => r.headerBody.category === "allergies"),
        };
      }),
    );
  });
