/**
 * One day at Harbor Family Clinic and the next morning. All of it is fictional.
 *
 * - Tuesday: a linked patient books and checks in with the app, an unlinked patient is seen and then
 *   links, one appointment is cancelled in the app and one is missed. A late walk-in is left unsigned.
 * - A simulated laboratory reports a result, which reaches the chart and the app under its own name. Reports
 *   of uncertain origin are held. The physician signs an interpretation as a separate entry.
 * - The practice closes, and its process ends.
 * - Wednesday: the walk-in's physician signs in again, finds the visit and signs it.
 */
import assert from "node:assert/strict";
import type { ChartRecord, Client, DocumentationInput } from "@glanis/api-contract";
import { ClinicianId, isExternalAuthor, OrganizationId, type Subject } from "@glanis/domain";
import type { PatientWallet } from "@glanis/patient-core";
import { zonedToInstant } from "../../services/scheduling-slots";
import { EXCHANGE, kidneyPanel, LABORATORY } from "./lab";
import type { Practice } from "./practice";

const HARBOR = OrganizationId.make("org-harbor");
const OKAFOR = ClinicianId.make("clin-okafor");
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

/** The laboratory reports on today's booked patient. Only the report whose origin and patient are certain is filed. */
async function receiveReports(
  practice: Practice,
  { nurse, doctor, admin }: Pick<ReturnType<typeof staffOf>, "nurse" | "doctor" | "admin">,
  patient: DemoPatient,
  subject: Subject,
  wallet: PatientWallet,
): Promise<void> {
  const { token } = await practice.act("admin", `registers ${EXCHANGE} as a report source`, () =>
    admin.reports.addSource({ payload: { name: EXCHANGE, authors: [LABORATORY] } }),
  );
  const { mrn, birthDate, name: displayName } = patient;
  const identity = { mrn, birthDate, displayName };
  const values = { potassium: 4.4, creatinine: 1.4 };
  const issuedAt = local(TODAY, "12:05").toISOString();
  const report = kidneyPanel(identity, values, { reportId: "TW-1001", issuedAt });
  await practice.advanceTo(local(TODAY, "12:10"));
  const lab = practice.partner(token);
  await practice.fails("an unknown sender", "delivers a report", "refused 401", () =>
    practice.partner("not-a-credential").deliver({ payload: report }),
  );
  const first = await practice.act("lab", "delivers report TW-1001", () => lab.deliver({ payload: report }));
  const again = await practice.act("lab", "delivers report TW-1001 again", () => lab.deliver({ payload: report }));
  assert.deepEqual(again, first, "A repeated delivery should not file a second report");
  await practice.act("lab", "delivers a report by a laboratory the clinic does not know", () =>
    lab.deliver({
      payload: { ...report, reportId: "TW-1002", author: { organization: "Unlisted Laboratory (demo)" } },
    }),
  );
  await practice.act("lab", "delivers a report with another birth date", () =>
    lab.deliver({ payload: { ...report, reportId: "TW-1003", patient: { ...identity, birthDate: "1900-01-01" } } }),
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
}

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
    const { records } = await doctor.clinician.chart({ params: { subject: subjects[role] } });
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
      records: records
        .map(({ header: { body }, content: { encounterId: _, interprets, ...content } }) =>
          JSON.stringify({
            category: body.category,
            author: isExternalAuthor(body.author)
              ? { ...body.author, source: body.author.source.name }
              : body.author.clinicianId,
            interprets: records.find((r) => r.header.body.versionId === interprets?.versionId)?.content.title,
            signedOffAt: body.signedOffAt,
            replaced: replaced.has(body.versionId),
            content,
          }),
        )
        .sort()
        .map((r) => JSON.parse(r) as unknown),
    };
  }
  const { reports: held } = await doctor.reports.held();
  practice.observe({
    held: held.map(({ id: _, ...report }) => report),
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
  await sign(practice, doctor, arrived.id, patients.booked);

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
  await sign(practice, doctor, encounterId, patients.linksToday);
  wallets.linksToday = await link("linksToday");
  const visits = wallets.linksToday.records().filter((r) => r.version.header.body.category === "encounters");
  assert.equal(visits.length, 2, "A newly linked wallet should receive the visits from before the link");

  assert(wallets.booked);
  await receiveReports(practice, { nurse, doctor, admin }, patients.booked, subjects.booked, wallets.booked);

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

  // The physician goes home without signing it, and leaves the browser signed in.
  await practice.advanceTo(local(TODAY, "17:30"));
  await practice.act("physician", "signs in to the web app", () => practice.signIn(OKAFOR));
  await observe(practice, wallets, seed);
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
  const { revision, documentation } = await doctor.encounters.get({ params });
  assert.equal(documentation.sections[0]?.text, "Asthma flare after a cold.", "Yesterday's note should be kept");

  const { desk, nurse, admin } = staffOf(practice);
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

  const { reports: held } = await doctor.reports.held();
  assert.deepEqual(
    held.map((r) => [r.reportId, ...r.reasons]),
    [
      ["TW-1002", "unknown-author"],
      ["TW-1003", "patient-not-matched"],
    ],
    "Yesterday's uncertain reports should still be held",
  );

  await practice.advanceTo(local(TOMORROW, "08:15"));
  assert(waiting.records().length > recordsBefore, "The visit signed today should reach the wallet");
  await observe(practice, wallets, seed);
}
