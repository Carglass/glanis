/**
 * One day at Harbor Family Clinic and the next morning. All of it is fictional.
 *
 * - Tuesday: a linked patient books and checks in with the app, an unlinked patient is seen and then
 *   links, one appointment is cancelled in the app and one is missed. A late walk-in is left unsigned.
 * - A simulated laboratory reports part of a result, which reaches the chart and the app under its own name and
 *   leaves its order waiting. Reports whose origin, patient or order is uncertain are held. The physician signs an
 *   interpretation as a separate entry.
 * - The physician orders two tests from that laboratory. One order needs several attempts, across the restart,
 *   and still reaches the laboratory once. The other waits for its result overnight, with a printed requisition.
 * - The laboratory leaves out the sensitivity labels of the orders. Each result keeps its order's label anyway.
 * - The practice closes, and its process ends.
 * - Wednesday: the walk-in's physician signs in again, finds the visit and signs it.
 *   Yesterday's held reports are still there: the physician attaches one and rejects one. The laboratory completes
 *   its first report and then corrects it. It also reports on a cancelled order, which is held.
 *   Yesterday's orders are still waiting. A cancelled and a retracted visit leave theirs flagged, and the
 *   physician records how the first was settled with the laboratory.
 * - Results wait for review through the night. The physician reviews one, and its laboratory then corrects it to a
 *   critical value. Nobody acts for an hour, so it goes to the covering physician, who reviews it.
 * - Results reach the patient's app without waiting for a review. The physician holds one order's result for a stated
 *   reason, through the night, until they lift it. The report attached by hand reaches the right patient, and both
 *   the chart and the app show it as cancelled once its laboratory withdraws it.
 * - With a review, the physician signs a note to the patient and gives the nurse a follow-up. The answer is lost, and
 *   asking again sends nothing twice. When the laboratory corrects the result, the note is flagged until the covering
 *   physician signs a new one. A patient without the app is told by the nurse, who records each attempt.
 */
import assert from "node:assert/strict";
import type { ChartRecord, Client, DocumentationInput, ResultAcknowledgement } from "@glanis/api-contract";
import { ClinicianId, type ClinicianLabel, isExternalAuthor, OrganizationId, type Subject } from "@glanis/domain";
import type { PatientWallet } from "@glanis/patient-core";
import { requisitionDocument } from "../../../../../apps/clinician-web/src/encounters/requisition";
import { zonedToInstant } from "../../services/scheduling-slots";
import { EXCHANGE, kidneyPanel, LABORATORY, type SimulatedLab } from "./lab";
import type { Practice } from "./practice";

const HARBOR = OrganizationId.make("org-harbor");
const OKAFOR = ClinicianId.make("clin-okafor");
/** The colleague who covers for them. */
const LINDGREN = ClinicianId.make("clin-lindgren");
/** What a wallet reports when it syncs while the clinic is closed. */
const OFFLINE = "Transport error (GET https://harbor.test/v1/feed): The clinic is closed";
const TIME_ZONE = "America/New_York";
/** When the returning patients were first seen, when today's visits were booked, and the two days. */
const FIRST_VISITS = "2026-03-03";
const BOOKINGS = "2026-05-26";
const TODAY = "2026-06-02";
const TOMORROW = "2026-06-03";

/** A clinic wall-clock time as an instant. */
const local = (date: string, time: string): Date => {
  const [hours = 0, minutes = 0] = time.split(":").map(Number);
  const instant = zonedToInstant(date, hours * 60 + minutes, TIME_ZONE);
  assert(instant !== null);
  return new Date(instant);
};

export const PHASES = {
  day: { start: local(FIRST_VISITS, "08:00"), run: replayDay },
  "next-morning": { start: local(TOMORROW, "07:30"), run: replayNextMorning },
} as const;

/** A small linear congruential generator, so that one seed always gives the same patients. */
function randomFrom(seed: number): (min: number, max: number) => number {
  let state = seed % 2 ** 32;
  return (min, max) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return min + Math.floor((state / 2 ** 32) * (max - min + 1));
  };
}

const FIRST_NAMES = ["Alma", "Bruno", "Celia", "Dario", "Edith", "Farid", "Greta", "Hugo", "Iris", "Jonas"];
const LAST_NAMES = ["Abara", "Bellweather", "Castellan", "Dunmore", "Eskola", "Fairlie", "Gantry", "Holloway"];
const ROLES = ["booked", "linksToday", "cancels", "misses", "walksIn"] as const;
type Role = (typeof ROLES)[number];

/** The five patients of `seed`: names, birth dates and body measurements. Every one is labelled as demo data. */
function patientsOf(seed: number) {
  const random = randomFrom(seed);
  const pools = { first: [...FIRST_NAMES], last: [...LAST_NAMES] };
  const take = (names: string[]) => names.splice(random(0, names.length - 1), 1)[0];
  const pad = (n: number) => String(n).padStart(2, "0");
  const patient = (index: number) => ({
    name: `${take(pools.first)} ${take(pools.last)} (demo)`,
    birthDate: `${random(1945, 1998)}-${pad(random(1, 12))}-${pad(random(1, 28))}`,
    mrn: `DEMO-${index + 1}`,
    vitals: {
      systolicMmHg: random(118, 158),
      diastolicMmHg: random(70, 95),
      heightCm: random(152, 190),
      weightKg: random(55, 105),
    },
  });
  return Object.fromEntries(ROLES.map((role, index) => [role, patient(index)])) as Record<
    Role,
    ReturnType<typeof patient>
  >;
}
type DemoPatient = ReturnType<typeof patientsOf>[Role];

const staffOf = (practice: Practice) => ({
  desk: practice.staff("dev-harbor-desk"),
  nurse: practice.staff("dev-harbor-nurse"),
  doctor: practice.staff("dev-okafor"),
  cover: practice.staff("dev-lindgren"),
  admin: practice.staff("dev-harbor-admin"),
});

const diagnosis = (title: string, code: string, addToProblemList: boolean) => ({
  title,
  code: { system: "http://hl7.org/fhir/sid/icd-10-cm", code },
  primary: true,
  addToProblemList,
});

type Findings = Pick<DocumentationInput, "diagnoses" | "carePlan"> & {
  assessment: string;
  start?: { title: string; instructions: string };
  /** The title of the active medication to stop. */
  stop?: string;
};

/** The nurse rooms the patient, confirming every medication and allergy on the chart. */
async function room(practice: Practice, nurse: Client, encounterId: string, patient: DemoPatient): Promise<void> {
  await practice.act("nurse", `rooms ${patient.name}`, async () => {
    const params = { encounterId };
    const arrived = await nurse.encounters.get({ params });
    const chart = await nurse.encounters.clinicalSummary({ params: { subject: arrived.subject } });
    const pick = ({ recordId, versionId, title }: (typeof chart.medications)[number]) => ({
      recordId,
      versionId,
      title,
    });
    const saved = await nurse.encounters.saveRooming({
      params,
      payload: {
        expectedRevision: arrived.revision,
        rooming: {
          chiefComplaint: arrived.rooming.chiefComplaint,
          vitals: patient.vitals,
          medicationReconciliation: chart.medications.map((m) => ({ ...pick(m), status: "taking" as const })),
          allergyReview: { state: "no-known-allergies", items: [], added: [] },
        },
      },
    });
    await nurse.encounters.completeRooming({ params, payload: { expectedRevision: saved.revision } });
  });
}

const reportsIn = (records: readonly ChartRecord[]) => records.filter((r) => isExternalAuthor(r.header.body.author));

const CRITICAL_POTASSIUM = 6.8;
const KIDNEY = { potassium: 4.4, creatinine: 1.4 };

/** What the laboratory received for an order. */
const receivedOrder = (practice: Practice, orderId: string) => {
  const found = practice.lab.orders().find(({ order: o }) => o?.orderId === orderId)?.order;
  assert(found, "The laboratory should have the order");
  return found;
};

/** The laboratory reports on today's booked patient. Only the report that is certain in every respect is filed. */
async function receiveReports(
  practice: Practice,
  { nurse, doctor, admin }: Pick<ReturnType<typeof staffOf>, "nurse" | "doctor" | "admin">,
  orderId: string,
  subject: Subject,
  wallet: PatientWallet,
): Promise<string> {
  const { token } = await practice.act("admin", `registers ${EXCHANGE} as a report source`, () =>
    admin.reports.addSource({ payload: { name: EXCHANGE, authors: [LABORATORY] } }),
  );
  const issuedAt = local(TODAY, "12:05").toISOString();
  const report = kidneyPanel(receivedOrder(practice, orderId), KIDNEY, {
    reportId: "TW-1001",
    status: "partial",
    issuedAt,
  });
  const { patient } = report;
  await practice.advanceTo(local(TODAY, "12:10"));
  const lab = practice.partner(token);
  await practice.fails("an unknown sender", "delivers a report", "refused 401", () =>
    practice.partner("not-a-credential").deliver({ payload: report }),
  );
  const first = await practice.act("lab", "delivers a partial report, TW-1001", () => lab.deliver({ payload: report }));
  const again = await practice.act("lab", "delivers report TW-1001 again", () => lab.deliver({ payload: report }));
  assert.deepEqual(again, first, "A repeated delivery should not file a second report");
  await practice.act("lab", "delivers a report by a laboratory the clinic does not know", () =>
    lab.deliver({
      payload: { ...report, reportId: "TW-1002", author: { organization: "Unlisted Laboratory (demo)" } },
    }),
  );
  await practice.act("lab", "delivers a report with another birth date", () =>
    lab.deliver({ payload: { ...report, reportId: "TW-1003", patient: { ...patient, birthDate: "1900-01-01" } } }),
  );
  await practice.act("lab", "delivers a report that names an unknown order", () =>
    lab.deliver({ payload: { ...report, reportId: "TW-1004", orderId: "TW-ORDER-1" } }),
  );

  await practice.advanceTo(local(TODAY, "12:20"));
  const chart = await doctor.clinician.chart({ params: { subject } });
  const [filed, ...others] = reportsIn(chart.records);
  assert(filed && others.length === 0, "Exactly one report should reach the chart");
  assert.deepEqual(
    reportsIn(wallet.records().map((r) => r.version)).map((r) => r.header.body),
    [filed.header.body],
    "The same report, and no other, should reach the wallet",
  );
  const order = (await doctor.labOrders.outstanding()).orders.find((o) => o.id === orderId);
  assert.equal(order?.status, "placed", "A partial report should leave its order waiting");
  const { author, recordId, versionId } = filed.header.body;
  assert(isExternalAuthor(author) && author.organization === LABORATORY && author.source.name === EXCHANGE);
  assert(!("clinicianId" in author), "No clinician should appear to have written or signed the report");

  const { id: draftId, revision } = await practice.act("nurse", "drafts an interpretation of the report", () =>
    nurse.clinician.createDraft({
      params: { subject },
      payload: {
        clientDraftId: "interpretation",
        category: "results",
        labels: [],
        content: {
          title: "Interpretation of the metabolic panel",
          text: "Creatinine slightly raised. Repeat in six weeks.",
          interprets: { recordId, versionId },
        },
      },
    }),
  );
  const signature = { params: { draftId }, payload: { expectedRevision: revision } };
  await practice.fails("nurse", "tries to sign the interpretation", "refused 403", () =>
    nurse.clinician.signOffDraft(signature),
  );
  await practice.act("physician", "signs the interpretation", () => doctor.clinician.signOffDraft(signature));
  return token;
}

const longDate = (date: string) => new Date(date).toLocaleDateString("en", { dateStyle: "long", timeZone: "UTC" });

const panel = { system: "http://loinc.org", code: "24320-4", display: "Basic metabolic panel" };

/** The nurse drafts an order for the visit's diagnosis, owned by the physician, who authorizes it. */
async function order(
  practice: Practice,
  encounterId: string,
  patient: DemoPatient,
  diagnosisCode: string,
  expectedBy: string,
  labels: readonly ClinicianLabel[] = [],
): Promise<string> {
  const { nurse, doctor } = staffOf(practice);
  const { id } = await practice.act("nurse", `drafts a laboratory order for ${patient.name}`, () =>
    nurse.labOrders.draft({
      params: { encounterId },
      payload: {
        submissionId: crypto.randomUUID(),
        title: "Basic metabolic panel",
        code: panel,
        instructions: "Fasting sample",
        diagnoses: [diagnosis("", diagnosisCode, false).code],
        ownerId: OKAFOR,
        expectedBy,
        labels,
      },
    }),
  );
  const params = { orderId: id };
  await practice.fails("nurse", "tries to authorize the order", "refused 403", () =>
    nurse.labOrders.authorize({ params }),
  );
  const placed = await practice.act("physician", "authorizes the order", () => doctor.labOrders.authorize({ params }));
  assert.equal(placed.status, "placed");
  assert.equal(placed.delivery, null, "Authorizing an order should not claim that the laboratory has it");
  return id;
}

/** The physician sends an order while the laboratory treats it as `answer` says. */
const send = (practice: Practice, orderId: string, answer: SimulatedLab["answer"], expected: string) =>
  practice.act("physician", `sends an order; the laboratory ${answer}`, async () => {
    practice.lab.answer = answer;
    const sent = await staffOf(practice).doctor.labOrders.send({ params: { orderId } });
    assert.deepEqual([sent.status, sent.delivery?.status], ["placed", expected]);
  });

/** The physician prints an order's requisition, as the web app does. */
async function printRequisition(practice: Practice, orderId: string, patient: DemoPatient, known: string[][]) {
  const { nurse, doctor } = staffOf(practice);
  const params = { orderId };
  await practice.fails("nurse", "tries to issue the requisition", "refused 403", () =>
    nurse.labOrders.issueRequisition({ params }),
  );
  const html = await practice.act("physician", `issues a requisition for ${patient.name}`, async () =>
    requisitionDocument(await doctor.labOrders.issueRequisition({ params }), TIME_ZONE),
  );
  const rows = [...html.matchAll(/<th scope="row">([^<]*)<\/th><td>([^<]*)<\/td>/g)].map((m) => [m[1], m[2]]);
  const blanks = [
    "Patient sex",
    "Requesting clinician address",
    "Requesting clinician contact",
    "Contact for critical results",
    "Specimen source",
    "Collection date",
    "Collection time",
  ];
  assert.deepEqual(rows, [["Order number", orderId], ...known, ...blanks.map((label) => [label, ""])]);
  practice.observe({ requisition: rows.slice(1) });
}

/** The orders that still need someone, without random ids. */
const outstanding = async (doctor: Client) =>
  (await doctor.labOrders.outstanding()).orders.map(({ id: _, encounterId: _visit, patient, owner, flag, ...o }) => ({
    ...o,
    settled: flag?.reconciliation?.outcome ?? null,
    patient: patient?.displayName ?? null,
    owner: owner.displayName,
    flag: flag?.reason ?? null,
  }));

/** What somebody still has to do about a result, without random ids. */
const followUps = async (staff: Client) =>
  (await staff.reports.followUps()).followUps.map((f) => ({
    kind: f.kind,
    patient: f.patient.displayName,
    owner: f.owner?.clinicianId ?? null,
    dueOn: f.dueOn,
    openedAt: f.openedAt,
  }));

/** The results in-basket, without random ids. */
const inBasket = async (doctor: Client) =>
  (await doctor.reports.unreviewed()).results.map((r) => ({
    patient: r.patient.displayName,
    reason: r.reason,
    openedAt: r.openedAt,
    dueAt: r.dueAt,
    escalated: r.escalated,
    physician: r.physician?.clinicianId ?? null,
  }));

async function document(
  practice: Practice,
  doctor: Client,
  encounterId: string,
  patient: DemoPatient,
  findings: Findings,
): Promise<void> {
  await practice.act("physician", `documents the visit of ${patient.name}`, async () => {
    const params = { encounterId };
    const encounter = await doctor.encounters.get({ params });
    const { medications } = await doctor.encounters.clinicalSummary({ params: { subject: encounter.subject } });
    const { assessment, start, stop, ...rest } = findings;
    const stopped = medications.filter((m) => m.title === stop);
    assert.equal(stopped.length, stop ? 1 : 0, `${patient.name} should be on ${stop}`);
    await doctor.encounters.saveDocumentation({
      params,
      payload: {
        expectedRevision: encounter.revision,
        documentation: {
          ...encounter.documentation,
          ...rest,
          sections: encounter.documentation.sections.map((s) => ({ ...s, text: assessment })),
          medicationChanges: [
            ...stopped.map(({ recordId, versionId }) => ({ action: "stop" as const, recordId, versionId })),
            ...(start ? [{ action: "start" as const, ...start }] : []),
          ],
        },
      },
    });
  });
}

const sign = (practice: Practice, doctor: Client, encounterId: string, patient: DemoPatient) =>
  practice.act("physician", `signs the visit of ${patient.name}`, async () => {
    const params = { encounterId };
    const { revision, subject } = await doctor.encounters.get({ params });
    // As in the web app, the physician confirms the chart entries they looked at.
    const { problems, medications, allergies } = await doctor.encounters.clinicalSummary({ params: { subject } });
    const reviewedVersions = [...problems, ...medications, ...allergies].map((r) => r.versionId);
    return doctor.encounters.sign({ params, payload: { expectedRevision: revision, reviewedVersions } });
  });

/** What the desk, the care team and the linked patients see, without random ids. */
async function observe(practice: Practice, wallets: Partial<Record<Role, PatientWallet>>, seed: number): Promise<void> {
  const { desk, doctor, admin } = staffOf(practice);
  const { appointments } = await desk.scheduling.listAppointments({
    query: { from: local(TODAY, "00:00").toISOString(), to: local(TOMORROW, "23:59").toISOString() },
  });
  const patients = patientsOf(seed);
  const statusOf = (role: Role) => appointments.find((a) => a.mrn === patients[role].mrn)?.status;
  assert.deepEqual(
    ROLES.map(statusOf),
    ["checked_in", "checked_in", "cancelled", "no_show", "checked_in"],
    "The desk should see how each appointment ended",
  );
  const unsigned = (await admin.encounters.tracker()).encounters;
  const subjects = await subjectsOf(doctor, seed);
  const charts: Record<string, unknown> = {};
  for (const [role, { name }] of Object.entries(patients) as [Role, DemoPatient][]) {
    const { records, resultReviews } = await doctor.clinician.chart({ params: { subject: subjects[role] } });
    const replaced = new Set(records.map((r) => r.header.body.previousVersionId));
    const wallet = wallets[role];
    if (wallet) {
      // A wallet shows the current version of every record, each verified against the clinic's key on arrival.
      const current = records.map((r) => r.header.body.versionId).filter((id) => !replaced.has(id));
      const held = wallet.records().map((r) => r.version.header.body.versionId);
      assert.deepEqual(held.sort(), current.sort(), `The wallet of ${name} should match the chart`);
    }
    charts[name] = {
      linked: wallet !== undefined,
      reviews: resultReviews.map(({ reason, open, escalated, openedAt, dueAt, reviewed }) => ({
        reason,
        open,
        escalated,
        openedAt,
        dueAt,
        reviewed: reviewed && [reviewed.by.clinicianId, reviewed.at],
      })),
      records: records
        .map(({ header: { body }, content: { encounterId: _, interprets, order: signedOrder, ...content } }) =>
          JSON.stringify({
            category: body.category,
            labels: body.labels,
            author: isExternalAuthor(body.author)
              ? // The report names its order, whose id is random, so its hash is too.
                { ...body.author, source: body.author.source.name, reportHash: undefined }
              : body.author.clinicianId,
            interprets: records.find((r) => r.header.body.versionId === interprets?.versionId)?.content.title,
            signedOffAt: body.signedOffAt,
            replaced: replaced.has(body.versionId),
            order: signedOrder && { ...signedOrder, id: undefined, tracked: signedOrder.id !== undefined },
            content,
          }),
        )
        .sort()
        .map((r) => JSON.parse(r) as unknown),
    };
  }
  const { reports: held } = await doctor.reports.held();
  practice.observe({
    outstandingOrders: await outstanding(doctor),
    unreviewed: await inBasket(doctor),
    followUps: await followUps(doctor),
    // What the laboratory itself holds, to compare with what the clinic believes.
    laboratory: practice.lab.orders().map(({ order: received, ...rest }) => {
      assert(received);
      const { orderId: _, ...message } = received;
      return { ...rest, ...message };
    }),
    held: held.map(({ id: _, orderId: _order, owner, ...report }) => ({
      ...report,
      owner: owner?.displayName ?? null,
    })),
    schedule: appointments.map((a) => ({
      patient: a.patientName,
      start: a.start,
      type: a.appointmentTypeName,
      status: a.status,
      bookedBy: a.bookedBy,
      walkIn: a.walkIn,
      checkIn: a.checkInSource,
      visit: a.visit?.status ?? null,
      cancelReason: a.cancelReason,
    })),
    unsigned: unsigned.map((e) => ({ patient: e.patientName, clinician: e.clinician?.displayName, status: e.status })),
    charts,
  });
}

/** Each patient's id at the clinic, found by MRN as staff would. */
async function subjectsOf(staff: Client, seed: number): Promise<Record<Role, Subject>> {
  const { patients } = await staff.clinician.listPatients();
  return Object.fromEntries(
    Object.entries(patientsOf(seed)).map(([role, { mrn }]) => {
      const found = patients.find((p) => p.mrn === mrn);
      assert(found, `${mrn} should be registered`);
      return [role, found.subject];
    }),
  ) as Record<Role, Subject>;
}

async function replayDay(practice: Practice, seed: number): Promise<void> {
  const patients = patientsOf(seed);
  await practice.open();
  const { desk, nurse, doctor, admin } = staffOf(practice);
  assert.equal((await desk.clinician.listPatients()).patients.length, 0, "The replay starts with an empty clinic");

  // March: the practice is set up, and today's returning patients are seen for the first time.
  const visitType = await practice.act("admin", "sets up the schedule", async () => {
    const settings = await admin.scheduling.settings();
    await admin.scheduling.updateSettings({
      payload: { ...settings, timeZone: TIME_ZONE, selfCheckInRequiresCode: false, patientCancelCutoffHours: 2 },
    });
    for (const weekday of [1, 2, 3, 4, 5]) {
      await admin.scheduling.createScheduleTemplate({
        payload: {
          clinicianId: OKAFOR,
          weekday,
          startTime: "09:00",
          endTime: "17:00",
          slotMinutes: 30,
          effectiveFrom: FIRST_VISITS,
          effectiveTo: null,
        },
      });
    }
    return admin.scheduling.createAppointmentType({
      payload: {
        name: "Office visit",
        durationMinutes: 30,
        patientBookable: true,
        active: true,
        noteTemplateId: null,
      },
    });
  });
  for (const { name, birthDate, mrn } of Object.values(patients)) {
    await practice.act("desk", `registers ${name}`, () =>
      desk.clinician.registerPatient({ payload: { displayName: name, birthDate, mrn } }),
    );
  }
  const subjects = await subjectsOf(desk, seed);

  const walkIn = async (role: Role, reasonForVisit: string) => {
    const { encounterId } = await practice.act("desk", `checks in ${patients[role].name}, a walk-in`, () =>
      desk.scheduling.walkIn({
        payload: {
          submissionId: crypto.randomUUID(),
          subject: subjects[role],
          clinicianId: OKAFOR,
          appointmentTypeId: visitType.id,
          reasonForVisit,
        },
      }),
    );
    return encounterId;
  };
  const firstVisit = async (role: Role, time: string, reason: string, findings: Findings) => {
    await practice.advanceTo(local(FIRST_VISITS, time));
    const encounterId = await walkIn(role, reason);
    await room(practice, nurse, encounterId, patients[role]);
    await document(practice, doctor, encounterId, patients[role], findings);
    await sign(practice, doctor, encounterId, patients[role]);
  };
  await firstVisit("booked", "09:00", "High readings at home", {
    assessment: "Blood pressure high on three home readings.",
    diagnoses: [diagnosis("Essential hypertension", "I10", true)],
    start: { title: "Lisinopril 10 mg tablet", instructions: "One tablet every morning" },
    carePlan: "Home blood pressure log. Review in three months.",
  });
  await firstVisit("linksToday", "10:00", "Tired and thirsty", {
    assessment: "New type 2 diabetes.",
    diagnoses: [diagnosis("Type 2 diabetes mellitus", "E11.9", true)],
    start: { title: "Metformin 500 mg tablet", instructions: "One tablet twice a day with food" },
    carePlan: "Diet and activity advice. Review in three months.",
  });
  await firstVisit("walksIn", "11:00", "Wheeze at night", {
    assessment: "Mild intermittent asthma.",
    diagnoses: [diagnosis("Mild intermittent asthma", "J45.20", true)],
    start: { title: "Albuterol inhaler", instructions: "Two puffs when needed" },
    carePlan: "Return if the inhaler is needed more than twice a week.",
  });

  const link = async (role: Role) => {
    const { name, mrn } = patients[role];
    const { code } = await practice.act("desk", `gives ${name} a link code`, () =>
      desk.clinician.issueLinkCode({ params: { subject: subjects[role] } }),
    );
    return practice.act(name, "links the app to the clinic", () => practice.link(mrn, code));
  };
  const wallets: Partial<Record<Role, PatientWallet>> = {};
  for (const role of ["booked", "cancels", "walksIn"] as const) wallets[role] = await link(role);
  const app = (role: Role) => {
    const wallet = wallets[role];
    assert(wallet, `${patients[role].name} should be linked`);
    return wallet.scheduling(HARBOR);
  };

  // A week ahead: two patients book in the app and two at the desk.
  await practice.advanceTo(local(BOOKINGS, "10:00"));
  const slot = (time: string) => ({
    clinicianId: OKAFOR,
    appointmentTypeId: visitType.id,
    start: local(TODAY, time).toISOString(),
  });
  const bookInApp = (role: Role, time: string, reasonForVisit: string) =>
    practice.act(patients[role].name, `books ${time} in the app`, () =>
      app(role).book({ ...slot(time), reasonForVisit }),
    );
  const bookAtDesk = (role: Role, time: string, reasonForVisit: string) =>
    practice.act("desk", `books ${patients[role].name} at ${time}`, () =>
      desk.scheduling.book({ payload: { ...slot(time), subject: subjects[role], reasonForVisit } }),
    );
  const booked = await bookInApp("booked", "10:00", "Blood pressure review");
  const toCancel = await bookInApp("cancels", "14:00", "New patient visit");
  const linksToday = await bookAtDesk("linksToday", "11:00", "Diabetes review");
  const toMiss = await bookAtDesk("misses", "13:00", "New patient visit");

  // Today.
  await practice.advanceTo(local(TODAY, "08:45"));
  await practice.act(patients.cancels.name, "cancels in the app", () =>
    app("cancels").cancel(toCancel.id, toCancel.revision, "Feeling better"),
  );

  await practice.advanceTo(local(TODAY, "09:50"));
  await practice.act(patients.booked.name, "checks in with the app", () =>
    app("booked").checkIn(booked.id, { expectedRevision: booked.revision }),
  );
  const [arrived] = (await nurse.encounters.tracker()).encounters;
  assert.equal(arrived?.subject, subjects.booked, "The nurse should see who checked in with the app");
  await room(practice, nurse, arrived.id, patients.booked);
  await practice.advanceTo(local(TODAY, "10:20"));
  await document(practice, doctor, arrived.id, patients.booked, {
    assessment: "Blood pressure still above target on lisinopril 10 mg.",
    diagnoses: [diagnosis("Essential hypertension", "I10", false)],
    stop: "Lisinopril 10 mg tablet",
    start: { title: "Lisinopril 20 mg tablet", instructions: "One tablet every morning" },
    carePlan: "Recheck in six weeks.",
  });
  const recordsBefore = wallets.booked?.records().length ?? 0;
  const contested = await order(practice, arrived.id, patients.booked, "I10", "2026-06-04", ["hiv-sti"]);
  await send(practice, contested, "is unreachable", "failed");
  assert.equal(practice.lab.receipts.length, 0);
  await sign(practice, doctor, arrived.id, patients.booked);
  await practice.fails("physician", "signs the same visit again", "refused 409", () =>
    doctor.encounters.sign({ params: { encounterId: arrived.id }, payload: { expectedRevision: 1 } }),
  );
  const signedOrders = (await doctor.clinician.chart({ params: { subject: subjects.booked } })).records.filter(
    (r) => r.content.order?.id === contested,
  );
  assert.equal(signedOrders.length, 1, "The signed visit should refer to its order exactly once");
  await send(practice, contested, "accepts, but its answer is lost", "failed");

  await practice.advanceTo(local(TODAY, "11:00"));
  assert((wallets.booked?.records().length ?? 0) > recordsBefore, "The signed visit should reach the linked wallet");
  const { encounterId } = await practice.act("desk", `checks in ${patients.linksToday.name}`, () =>
    desk.scheduling.checkIn({
      params: { appointmentId: linksToday.id },
      payload: { expectedRevision: linksToday.revision },
    }),
  );
  await room(practice, nurse, encounterId, patients.linksToday);
  await practice.advanceTo(local(TODAY, "11:25"));
  await document(practice, doctor, encounterId, patients.linksToday, {
    assessment: "Tolerating metformin. Home glucose improving.",
    diagnoses: [diagnosis("Type 2 diabetes mellitus", "E11.9", false)],
    carePlan: "Continue metformin. Review in three months.",
  });
  const waiting = await order(practice, encounterId, patients.linksToday, "E11.9", "2026-06-05", ["genetic"]);
  await send(practice, waiting, "accepts", "acknowledged");
  await sign(practice, doctor, encounterId, patients.linksToday);
  await printRequisition(practice, waiting, patients.linksToday, [
    ["Issued", "June 2, 2026 at 11:25 AM EDT"],
    ["Clinic", "Harbor Family Clinic"],
    ["Laboratory", LABORATORY],
    ["Patient", patients.linksToday.name],
    ["Date of birth", longDate(patients.linksToday.birthDate)],
    ["Medical record number", patients.linksToday.mrn],
    ["Test", "Basic metabolic panel"],
    ["Test code", "24320-4 (http://loinc.org)"],
    ["Instructions", "Fasting sample"],
    ["Diagnoses", "Type 2 diabetes mellitus, E11.9 (http://hl7.org/fhir/sid/icd-10-cm)"],
    ["Sensitivity", "Genetic"],
    ["Requesting clinician", "Dr. Amara Okafor"],
    ["Authorized", "June 2, 2026 at 11:25 AM EDT"],
    ["Result follow-up", "Dr. Amara Okafor"],
    ["Result expected by", "June 5, 2026"],
  ]);
  wallets.linksToday = await link("linksToday");
  const visits = wallets.linksToday.records().filter((r) => r.version.header.body.category === "encounters");
  assert.equal(visits.length, 2, "A newly linked wallet should receive the visits from before the link");

  assert(wallets.booked);
  const exchange = await receiveReports(practice, { nurse, doctor, admin }, contested, subjects.booked, wallets.booked);

  await practice.advanceTo(local(TODAY, "13:20"));
  await practice.act("desk", `marks ${patients.misses.name} as a no-show`, () =>
    desk.scheduling.markNoShow({
      params: { appointmentId: toMiss.id },
      payload: { expectedRevision: toMiss.revision },
    }),
  );

  await practice.advanceTo(local(TODAY, "16:40"));
  const late = await walkIn("walksIn", "Cough and wheeze since Sunday");
  await room(practice, nurse, late, patients.walksIn);
  await document(practice, doctor, late, patients.walksIn, {
    assessment: "Asthma flare after a cold.",
    diagnoses: [diagnosis("Mild intermittent asthma with exacerbation", "J45.21", false)],
    carePlan: "Inhaler every four hours for two days. Call if no better.",
  });

  // Its laboratory result comes back before the note is signed, under a name the clinic does not have.
  const urgent = await order(practice, late, patients.walksIn, "J45.21", "2026-06-04", ["hiv-sti"]);
  await send(practice, urgent, "accepts", "acknowledged");
  const personal = await order(practice, late, patients.walksIn, "J45.21", "2026-06-05");
  const hold = {
    params: { subject: subjects.walksIn },
    payload: {
      target: { kind: "order", orderId: personal } as const,
      reason: "Asked to hear this result in person first",
    },
  };
  await practice.fails("nurse", "tries to hold a result from the patient", "refused 403", () =>
    nurse.encounters.holdResults(hold),
  );
  await practice.act("physician", "holds the result of one order from the patient", () =>
    doctor.encounters.holdResults(hold),
  );
  await send(practice, personal, "accepts", "acknowledged");
  await practice.advanceTo(local(TODAY, "17:20"));
  const issuedAt = practice.now().toISOString();
  const report = kidneyPanel(receivedOrder(practice, urgent), KIDNEY, {
    reportId: "TW-1005",
    status: "final",
    issuedAt,
  });
  await practice.act("lab", "delivers a report with another name", () =>
    practice
      .partner(exchange)
      .deliver({ payload: { ...report, patient: { ...report.patient, displayName: "Robin Newname (demo)" } } }),
  );
  practice.keep("exchange", exchange);

  // The physician goes home without signing it, and leaves the browser signed in.
  await practice.advanceTo(local(TODAY, "17:30"));
  await practice.act("physician", "signs in to the web app", () => practice.signIn(OKAFOR));
  await observe(practice, wallets, seed);
}

/**
 * The physician goes through the reports held overnight. They attach the one under another name, whose order belongs
 * to `subject`, and reject the one with another birth date. Returns the order they attached a report to.
 */
async function resolveHeldReports(
  practice: Practice,
  { nurse, doctor }: Record<"nurse" | "doctor", Client>,
  subject: Subject,
): Promise<string> {
  const { reports } = await nurse.reports.held();
  assert.deepEqual(
    reports.map((r) => [r.reportId, ...r.reasons]),
    [
      ["TW-1002", "unknown-author", "order-not-matched"],
      ["TW-1003", "patient-not-matched"],
      ["TW-1004", "order-not-matched"],
      ["TW-1005", "patient-name-differs"],
    ],
    "Yesterday's uncertain reports should still be held",
  );
  const [, misborn, , renamed] = reports;
  assert(misborn && renamed?.orderId);
  const { orderId } = renamed;
  const params = { id: renamed.id };
  const attach = { params, payload: { subject, orderId, note: "Confirmed the new name with the patient" } };
  await practice.fails("nurse", "tries to read a held report", "refused 403", () =>
    nurse.reports.heldReport({ params }),
  );
  await practice.fails("nurse", "tries to attach a held report", "refused 403", () => nurse.reports.attachHeld(attach));
  const { report } = await practice.act("physician", "reads a held report", () =>
    doctor.reports.heldReport({ params }),
  );
  assert.equal(report.patient.displayName, "Robin Newname (demo)");
  const chart = async () =>
    reportsIn((await doctor.clinician.chart({ params: { subject } })).records).map(({ header: { body } }) => [
      body.versionId,
      ...body.labels,
    ]);
  assert.deepEqual(await chart(), [], "A held report should not be on the chart");
  const { versionId } = await practice.act("physician", "attaches it to its order", () =>
    doctor.reports.attachHeld(attach),
  );
  assert.deepEqual(await chart(), [[versionId, "hiv-sti"]], "An attached result should keep its order's label");
  await practice.act("physician", "rejects a report about someone else", () =>
    doctor.reports.rejectHeld({ params: { id: misborn.id }, payload: { note: "No such patient here" } }),
  );
  return orderId;
}

async function replayNextMorning(practice: Practice, seed: number): Promise<void> {
  const patients = patientsOf(seed);
  const patient = patients.walksIn;
  const wallets: Partial<Record<Role, PatientWallet>> = {};
  for (const role of ["booked", "linksToday", "cancels", "walksIn"] as const) {
    wallets[role] = await practice.wallet(patients[role].mrn);
  }
  const waiting = wallets.walksIn;
  assert(waiting);
  const recordsBefore = waiting.records().length;
  await practice.fails(patient.name, "syncs before the clinic opens", OFFLINE, () => waiting.sync());

  await practice.open();
  await practice.advanceTo(local(TOMORROW, "08:00"));
  const yesterday = practice.returningBrowser(OKAFOR);
  await practice.fails("physician", "carries on in yesterday's browser session", "refused 401", () =>
    yesterday.encounters.tracker(),
  );
  const doctor = await practice.act("physician", "signs in again", () => practice.signIn(OKAFOR));
  const { encounters } = await practice.act("physician", "looks for unsigned visits", () =>
    doctor.encounters.tracker(),
  );
  const [left] = encounters;
  assert(left && encounters.length === 1, "Exactly one visit should be left from yesterday");
  assert.equal(left.mrn, patient.mrn);
  assert.equal(left.clinician?.clinicianId, OKAFOR);
  const params = { encounterId: left.id };
  const { desk, nurse, admin } = staffOf(practice);
  assert.deepEqual(
    (await inBasket(doctor)).map((r) => [r.patient, r.reason, r.physician, r.escalated]),
    [[patients.booked.name, "reported", OKAFOR, false]],
    "Yesterday's unreviewed result should still wait for its physician",
  );
  const attached = await resolveHeldReports(practice, { nurse, doctor }, left.subject);
  const { revision, documentation } = await doctor.encounters.get({ params });
  assert.equal(documentation.sections[0]?.text, "Asthma flare after a cold.", "Yesterday's note should be kept");

  const others = { desk, nurse, admin, "another clinic's physician": practice.staff("dev-brandt") };
  for (const [actor, client] of Object.entries(others)) {
    await practice.fails(
      actor,
      `tries to sign the visit of ${patient.name}`,
      client === others["another clinic's physician"] ? "refused 404" : "refused 403",
      () => client.encounters.sign({ params, payload: { expectedRevision: revision } }),
    );
  }
  await sign(practice, doctor, left.id, patient);
  assert.equal((await doctor.encounters.tracker()).encounters.length, 0, "No visit should be left unsigned");

  const signedOrders = (await doctor.clinician.chart({ params: { subject: left.subject } })).records.filter(
    (r) => r.content.order?.id === attached,
  );
  assert.equal(signedOrders.length, 1, "The visit should refer to its order although the result came first");

  // Yesterday's orders came through the restart, and the one that seemed to fail is sent again.
  const before = (await doctor.labOrders.outstanding()).orders;
  assert.deepEqual(
    before.map((o) => [o.patient?.mrn, o.owner.clinicianId, o.delivery?.status, o.delivery?.attempts]),
    [
      [patients.booked.mrn, OKAFOR, "failed", 2],
      [patients.linksToday.mrn, OKAFOR, "acknowledged", 1],
      [patients.walksIn.mrn, OKAFOR, "acknowledged", 1],
    ],
    "Yesterday's orders should still be waiting, each with its owner",
  );
  const [contested, kept, personal] = before;
  assert(contested && kept && personal);
  await send(practice, contested.id, "accepts", "acknowledged");
  await send(practice, contested.id, "accepts", "acknowledged");
  assert.deepEqual(
    practice.lab.orders().map((o) => [o.order?.patient.mrn, o.timesReceived]),
    [
      [patients.booked.mrn, 2],
      [patients.linksToday.mrn, 1],
      [patients.walksIn.mrn, 1],
      [patients.walksIn.mrn, 1],
    ],
    "The laboratory should hold each order once, whatever it received",
  );

  // The laboratory completes yesterday's partial report, and later corrects it.
  const subjects = await subjectsOf(doctor, seed);
  const lab = practice.partner(practice.kept("exchange"));
  const deliver = (orderId: string, reportId: string, status: "final" | "corrected", potassium: number) =>
    practice.act("lab", `delivers a ${status} report, ${reportId}`, () =>
      lab.deliver({
        payload: kidneyPanel(
          receivedOrder(practice, orderId),
          { ...KIDNEY, potassium },
          { reportId, status, issuedAt: practice.now().toISOString() },
        ),
      }),
    );
  const filed = async () =>
    reportsIn((await doctor.clinician.chart({ params: { subject: subjects.booked } })).records)
      .sort((a, b) => a.header.body.signedOffAt.localeCompare(b.header.body.signedOffAt))
      .map(({ header: { body }, content }) => [
        isExternalAuthor(body.author) && body.author.status,
        content.observations?.[0]?.value,
        body.recordId,
        ...body.labels,
      ]);
  await deliver(contested.id, "TW-1001", "final", 4.4);
  assert(
    !(await doctor.labOrders.outstanding()).orders.some((o) => o.id === contested.id),
    "A complete report should end the wait for its order",
  );
  const reviewOf = async (client: Client) => {
    const { results } = await client.reports.unreviewed();
    const found = results.find((r) => r.orderId === contested.id);
    assert(found, "The result should wait for a review");
    return found;
  };
  const acknowledge = (client: Client, id: string, payload: ResultAcknowledgement = {}) =>
    client.reports.acknowledge({ params: { id }, payload });
  const openKinds = async () => (await followUps(nurse)).map((f) => [f.kind, f.patient, f.owner]);
  const { staff } = await nurse.practice.careTeam();
  const nurseId = staff.find((s) => s.role === "nurse")?.clinicianId;
  assert(nurseId);
  assert.deepEqual(
    await openKinds(),
    [["outdated-note", patients.booked.name, OKAFOR]],
    "What the physician signed about the partial result should wait for them again",
  );
  const complete = await reviewOf(doctor);
  const decision = {
    note: { text: "Your potassium is normal. Please repeat the blood test in six weeks." },
    followUp: { ownerId: nurseId, instructions: "Book the repeat blood test", dueOn: "2026-06-10" },
  };
  await practice.fails("nurse", "tries to review the result and sign a note", "refused 403", () =>
    acknowledge(nurse, complete.id, decision),
  );
  const answer = await practice.act(
    "physician",
    "reviews the complete result, with a note to the patient and a follow-up for the nurse",
    () => acknowledge(doctor, complete.id, decision),
  );
  const repeated = await practice.act("physician", "sends the same again, as if the answer was lost", () =>
    acknowledge(doctor, complete.id, decision),
  );
  assert.deepEqual(repeated, answer);
  assert.deepEqual(await openKinds(), [["task", patients.booked.name, nurseId]]);

  // Another laboratory result comes back, which yesterday's hold keeps from the patient.
  await deliver(personal.id, "TW-1007", "final", 4.2);
  const inApp = (role: Role) =>
    reportsIn(wallets[role]?.records().map((r) => r.version) ?? []).map(({ header: { body } }) =>
      isExternalAuthor(body.author) ? [body.author.reportId, body.author.status] : [],
    );
  const { resultHolds, unreleased } = await doctor.clinician.chart({ params: { subject: left.subject } });
  const [hold] = resultHolds;
  assert(hold && unreleased.length === 1, "The chart should show what the patient does not have yet");
  await practice.advanceTo(local(TOMORROW, "08:05"));
  assert.deepEqual(
    (["booked", "walksIn", "linksToday", "cancels"] as const).map(inApp),
    [[["TW-1001", "final"]], [["TW-1005", "final"]], [], []],
    "Unreviewed results should reach their own patients only, and the held one nobody",
  );

  const notesInApp = () =>
    (wallets.booked?.records() ?? [])
      .flatMap(({ version: { header, content } }) =>
        content.interprets ? [[header.body.signedOffAt, content.text, content.interprets.versionId]] : [],
      )
      .sort()
      .map(([, ...note]) => note);
  const sent = notesInApp();
  assert.deepEqual(
    [sent.length, sent.at(-1)],
    [2, [decision.note.text, complete.versionId]],
    "The note should reach the app once, beside the one from yesterday",
  );

  // The laboratory withdraws the result that the physician attached by hand.
  const withdrawn = kidneyPanel(receivedOrder(practice, attached), KIDNEY, {
    reportId: "TW-1005",
    status: "cancelled",
    issuedAt: practice.now().toISOString(),
  });
  await practice.act("lab", "cancels its report TW-1005", () =>
    lab.deliver({
      payload: {
        ...withdrawn,
        patient: { ...withdrawn.patient, displayName: "Robin Newname (demo)" },
        result: { ...withdrawn.result, observations: [] },
      },
    }),
  );
  const { recentResults } = await doctor.encounters.clinicalSummary({ params: { subject: left.subject } });
  assert.deepEqual(
    recentResults.map((r) => [r.reportedBy?.reportId, r.reportedBy?.status, r.observations?.length]).sort(),
    [
      ["TW-1005", "cancelled", 2],
      ["TW-1007", "final", 2],
    ],
    "The chart should show the withdrawn result as cancelled",
  );
  assert(
    (await inBasket(doctor)).some((r) => r.patient === patient.name && r.reason === "cancelled"),
    "A cancelled result should wait for a review",
  );

  await deliver(contested.id, "TW-1001", "corrected", CRITICAL_POTASSIUM);
  const versions = await filed();
  const record = versions[0]?.[2];
  assert.deepEqual(
    versions,
    [
      ["partial", 4.4, record, "hiv-sti"],
      ["final", 4.4, record, "hiv-sti"],
      ["corrected", CRITICAL_POTASSIUM, record, "hiv-sti"],
    ],
    "A correction should replace the result and keep what it replaced, and every version its order's label",
  );

  assert.deepEqual(
    (await openKinds()).sort(),
    [
      ["outdated-note", patients.booked.name, OKAFOR],
      ["task", patients.booked.name, nurseId],
    ],
    "The note about the replaced value should be flagged, and the nurse keep their follow-up",
  );
  const corrected = await reviewOf(doctor);
  assert.deepEqual([corrected.reason, corrected.escalated], ["corrected", false]);
  const { cover } = staffOf(practice);
  await practice.fails("nurse", "tries to review the corrected result", "refused 403", () =>
    acknowledge(nurse, corrected.id),
  );
  await practice.fails("covering physician", "acknowledges the version before the correction", "refused 409", () =>
    acknowledge(cover, complete.id),
  );

  // A visit is cancelled after its order went out. Only the physician then cancels the order at the laboratory.
  const { appointmentTypes } = await admin.scheduling.listAppointmentTypes();
  const [visitType] = appointmentTypes;
  assert(visitType);
  const { encounterId: abandoned } = await practice.act("desk", `checks in ${patients.misses.name}, a walk-in`, () =>
    desk.scheduling.walkIn({
      payload: {
        submissionId: crypto.randomUUID(),
        subject: subjects.misses,
        clinicianId: OKAFOR,
        appointmentTypeId: visitType.id,
        reasonForVisit: "Thirsty since yesterday",
      },
    }),
  );
  await room(practice, nurse, abandoned, patients.misses);
  await document(practice, doctor, abandoned, patients.misses, {
    assessment: "Possible diabetes.",
    diagnoses: [diagnosis("Polydipsia", "R63.1", false)],
    carePlan: "Blood test first.",
  });
  const orphan = await order(practice, abandoned, patients.misses, "R63.1", "2026-06-08");
  await send(practice, orphan, "accepts", "acknowledged");
  await practice.act("physician", `cancels the visit of ${patients.misses.name}`, async () => {
    const at = { encounterId: abandoned };
    const visit = await doctor.encounters.get({ params: at });
    await doctor.encounters.cancel({
      params: at,
      payload: { expectedRevision: visit.revision, reason: "Left without being seen" },
    });
  });
  const flagged = (await doctor.labOrders.outstanding()).orders.find((o) => o.id === orphan);
  assert.deepEqual([flagged?.status, flagged?.flag?.reason], ["placed", "visit-cancelled"]);
  const cancelOrder = { params: { orderId: orphan }, payload: { reason: "Patient left" } };
  await practice.fails("nurse", "tries to cancel the order", "refused 403", () => nurse.labOrders.cancel(cancelOrder));
  await practice.act("physician", "cancels the order", () => doctor.labOrders.cancel(cancelOrder));
  await practice.act("physician", "sends the cancellation; its answer is lost", async () => {
    practice.lab.answer = "accepts, but its answer is lost";
    const { status, cancellation } = await doctor.labOrders.send({ params: { orderId: orphan } });
    assert.deepEqual([status, cancellation?.status], ["cancelled", "pending"], "The test might still be run");
  });

  // The laboratory ran the test all the same, so its report waits for a person.
  await deliver(orphan, "TW-1006", "final", 4.1);
  const unexpected = (await doctor.reports.held()).reports.at(-1);
  assert.deepEqual(
    [unexpected?.reportId, unexpected?.reasons, unexpected?.owner?.clinicianId],
    ["TW-1006", ["order-cancelled"], OKAFOR],
  );

  // On the telephone the laboratory says it will not run the test. Its own acknowledgement is still missing.
  assert(flagged?.flag);
  const settle = {
    params: { orderId: orphan },
    payload: { flaggedAt: flagged.flag.since, outcome: "will-not-run" as const, note: "Confirmed by telephone" },
  };
  await practice.fails("nurse", "tries to settle the flagged order", "refused 403", () =>
    nurse.labOrders.reconcile(settle),
  );
  const settled = await practice.act("physician", "settles the flagged order with the laboratory", () =>
    doctor.labOrders.reconcile(settle),
  );
  const { by, at: settledAt, outcome, note: settledNote } = settled.flag?.reconciliation ?? {};
  assert.deepEqual(
    [by?.clinicianId, settledAt, outcome, settledNote],
    [OKAFOR, local(TOMORROW, "08:05").toISOString(), "will-not-run", "Confirmed by telephone"],
  );
  assert.deepEqual(
    [settled.status, settled.cancellation?.status],
    ["cancelled", "pending"],
    "Settling an order should not acknowledge its cancellation",
  );

  // Yesterday's diabetes review turns out to be another patient's.
  await practice.act("physician", `retracts yesterday's visit of ${patients.linksToday.name}`, async () => {
    const { encounters: visits } = await doctor.encounters.listForPatient({ params: { subject: subjects.linksToday } });
    assert(visits[0]);
    const { publishedVersionIds } = await doctor.encounters.get({ params: { encounterId: visits[0].id } });
    const { records } = await doctor.clinician.chart({ params: { subject: subjects.linksToday } });
    const note = records.find((r) => r.header.body.versionId === publishedVersionIds[0]);
    assert(note);
    await doctor.encounters.retractRecord({
      params: { recordId: note.header.body.recordId },
      payload: { status: "retracted-wrong-patient", reason: "Written on the wrong chart" },
    });
  });
  const misfiled = (await doctor.labOrders.outstanding()).orders.find((o) => o.id === kept.id);
  assert(misfiled);
  assert.deepEqual(
    [misfiled.status, misfiled.flag?.reason, misfiled.patient, misfiled.encounterId],
    ["placed", "retracted-wrong-patient", null, null],
    "A misfiled order should wait for a decision without naming the wrong patient",
  );

  await practice.advanceTo(local(TOMORROW, "08:15"));
  assert(waiting.records().length > recordsBefore, "The visit signed today should reach the wallet");
  assert.deepEqual(
    [inApp("walksIn"), inApp("booked")],
    [[["TW-1005", "cancelled"]], [["TW-1001", "corrected"]]],
    "The patients should see the cancellation and the correction before anyone reviewed them",
  );
  const lift = { params: { id: hold.id } };
  await practice.fails("nurse", "tries to lift the hold", "refused 403", () => nurse.encounters.liftResultHold(lift));
  await practice.act("physician", "tells the patient in person and lifts the hold", () =>
    doctor.encounters.liftResultHold(lift),
  );

  // Nobody reviews the corrected critical result within the clinic's hour, so the covering physician does.
  await practice.advanceTo(local(TOMORROW, "09:04"));
  assert.equal((await reviewOf(cover)).escalated, false);
  assert.deepEqual(
    inApp("walksIn").sort(),
    [
      ["TW-1005", "cancelled"],
      ["TW-1007", "final"],
    ],
    "The held result should reach the patient once the hold is lifted",
  );
  await practice.advanceTo(local(TOMORROW, "09:05"));
  const overdue = await reviewOf(cover);
  assert.deepEqual([overdue.id, overdue.escalated, overdue.physician?.clinicianId], [corrected.id, true, OKAFOR]);
  const review = await practice.act("covering physician", "reviews the overdue critical result, with a new note", () =>
    acknowledge(cover, overdue.id, { note: { text: "Your potassium is high. Please come to the clinic today." } }),
  );
  assert.deepEqual(review.reviewed?.by.clinicianId, LINDGREN);
  assert.equal((await reviewOf(cover).catch(() => null)) ?? null, null, "The review should be closed for everyone");
  const shown = reportsIn(wallets.booked?.records().map((r) => r.version) ?? []);
  assert.deepEqual(
    shown.map((r) => r.header.body.versionId),
    [overdue.versionId],
    "The patient should see the corrected result only",
  );
  const [task, ...rest] = (await nurse.reports.followUps()).followUps;
  assert(task?.kind === "task" && rest.length === 0, "The new note should settle the outdated one");
  await practice.act("nurse", "closes the follow-up", () =>
    nurse.reports.closeFollowUp({ params: { id: task.id }, payload: { note: "Seen today instead" } }),
  );

  // The result of the cancelled order is real, and its patient has no app.
  assert(unexpected);
  // Their browser session ended after an hour without use.
  const back = staffOf(practice).doctor;
  await practice.act("physician", "attaches the result of the cancelled order", () =>
    back.reports.attachHeld({
      params: { id: unexpected.id },
      payload: { subject: subjects.misses, orderId: orphan, note: "The laboratory ran it all the same" },
    }),
  );
  const unlinked = (await back.reports.unreviewed()).results.find((r) => r.orderId === orphan);
  assert(unlinked);
  await practice.act("physician", "reviews it, with a note that the nurse passes on", () =>
    acknowledge(back, unlinked.id, {
      note: { text: "Your blood test was normal.", contactOwnerId: nurseId },
    }),
  );
  const [contact] = (await nurse.reports.followUps()).followUps;
  assert.deepEqual([contact?.kind, contact?.owner?.clinicianId], ["contact", nurseId]);
  assert(contact);
  const call = (outcome: "no-answer" | "reached") => ({
    params: { id: contact.id },
    payload: { submissionId: crypto.randomUUID(), method: "phone", outcome } as const,
  });
  const missed = call("no-answer");
  await practice.act("nurse", `calls ${patients.misses.name}, who does not answer`, () =>
    nurse.reports.recordContact(missed),
  );
  await practice.advanceTo(local(TOMORROW, "10:30"));
  await practice.act("nurse", "records the same call again", () => nurse.reports.recordContact(missed));
  const told = await practice.act("nurse", `reaches ${patients.misses.name} by telephone`, () =>
    nurse.reports.recordContact(call("reached")),
  );
  assert.deepEqual(
    [told.attempts.map((a) => [a.outcome, a.at]), told.closed?.by?.clinicianId],
    [
      [
        ["no-answer", local(TOMORROW, "09:05").toISOString()],
        ["reached", local(TOMORROW, "10:30").toISOString()],
      ],
      nurseId,
    ],
  );
  const notes = notesInApp();
  assert.deepEqual(
    [notes.length, notes.at(-1)],
    [3, ["Your potassium is high. Please come to the clinic today.", overdue.versionId]],
    "The new note should be about the corrected result",
  );
  await observe(practice, wallets, seed);
}
