import type { ChartRecord, ExternalReport, ResultAcknowledgement } from "@glanis/api-contract";
import {
  ClinicianId,
  isExternalAuthor,
  OrganizationId,
  type RecordId,
  type RecordVersionHeader,
  type Subject,
  type VersionId,
  verifyRecordVersion,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { listAudit } from "../repos/audit";
import { listOrganizations } from "../repos/organizations";
import { rowsOf } from "../repos/rows";
import { orgRead } from "../services/context";
import { conn, openMemoryWallet, placeLabOrder, signRecord, startTestNode, type TestNode } from "./testing";

const ORG = OrganizationId.make("org-northside");
const LAB = "Tidewater Reference Laboratory (demo)";
const PATIENT = { mrn: "DEMO-7", displayName: "Lena Reported", birthDate: "1980-04-02" };
const POTASSIUM = { system: "http://loinc.org", code: "2823-3" };
const HIV = { system: "http://loinc.org", code: "75622-1" };

let t: TestNode;
let token: string;
let sourceId: string;
let subject: Subject;
let orderId: string;
let encounterId: string;
beforeEach(async () => {
  t = await startTestNode();
  const added = await admin().reports.addSource({ payload: { name: "Exchange (demo)", authors: [LAB] } });
  token = added.token;
  sourceId = added.source.id;
  ({ subject } = await desk().clinician.registerPatient({ payload: PATIENT }));
  ({ orderId, encounterId } = await placeLabOrder(t, subject, POTASSIUM));
});
afterEach(() => t.close());

const physician = () => t.clinician("dev-brandt");
const nurse = () => t.clinician("dev-moreau");
const admin = () => t.clinician("dev-admin");
const desk = () => t.clinician("dev-desk");

const report = (change: Partial<ExternalReport> = {}): ExternalReport => ({
  reportId: "R-1",
  status: "final",
  author: { organization: LAB, responsible: "Dr. Noor Halvorsen (demo)" },
  orderId,
  patient: PATIENT,
  issuedAt: "2026-06-01T08:00:00.000Z",
  sensitivity: ["genetic"],
  result: {
    title: "Potassium",
    code: POTASSIUM,
    observations: [{ name: "Potassium", value: 6.9, unit: "mmol/L", interpretation: "critical-high" }],
  },
  ...change,
});
const deliver = (payload: ExternalReport, credential = token) =>
  t.clinician(credential).reportIntake.deliver({ payload });
const chart = () => physician().clinician.chart({ params: { subject } });
const held = async () => (await nurse().reports.held()).reports;

async function linkedWallet() {
  const wallet = await openMemoryWallet({ now: () => t.clock.now(), fetch: t.fetch });
  await wallet.link(t.url, (await physician().clinician.issueLinkCode({ params: { subject } })).code);
  await wallet.sync();
  return wallet;
}

const holdOrder = (order: string) =>
  physician().encounters.holdResults({
    params: { subject },
    payload: { target: { kind: "order", orderId: order }, reason: "Will call them first" },
  });
/** The first value of each result in the app. */
const values = (wallet: Awaited<ReturnType<typeof linkedWallet>>) =>
  wallet.records().map((r) => r.version.content.observations?.[0]?.value);

/** Files `report()` and returns its record version. */
async function filed() {
  await deliver(report());
  const record = (await chart()).records.find((r) => isExternalAuthor(r.header.body.author));
  if (!record) throw new Error("The report should be on the chart");
  return record.header.body;
}

const interpret = ({ recordId, versionId }: Pick<RecordVersionHeader, "recordId" | "versionId">) =>
  nurse().clinician.createDraft({
    params: { subject },
    payload: {
      clientDraftId: crypto.randomUUID(),
      category: "results",
      labels: [],
      content: { title: "Interpretation", text: "Repeat today.", interprets: { recordId, versionId } },
    },
  });

describe("a matched, verified report", () => {
  it("reaches the chart and wallet under its laboratory's name, with its sensitivity and no local signature", async () => {
    const wallet = await linkedWallet();
    await deliver(report());
    await wallet.sync();

    const { records, summary } = await chart();
    expect(records).toHaveLength(1);
    const { author, labels, authoredAt } = records[0]?.header.body ?? {};
    expect(author).toEqual({
      kind: "external",
      organization: LAB,
      responsible: "Dr. Noor Halvorsen (demo)",
      source: { id: sourceId, name: "Exchange (demo)" },
      reportId: "R-1",
      status: "final",
      reportHash: expect.any(String),
    });
    expect(labels).toEqual(["genetic"]);
    expect(authoredAt).toBe("2026-06-01T08:00:00.000Z");
    expect(records[0]?.content.observations).toEqual(report().result.observations);
    expect(summary.recentResults[0]).toMatchObject({ abnormal: true, reportedBy: { organization: LAB } });

    // The wallet holds the signed version. Changing its stated origin breaks the clinic's signature.
    const [received] = wallet.records();
    expect(received?.version.header.body).toEqual(records[0]?.header.body);
    if (!received) throw new Error("The report should be in the wallet");
    const org = (await t.node.runEffect(listOrganizations)).find((o) => o.id === conn(wallet, ORG).organizationId);
    const body = received.version.header.body;
    const forged = { ...body, author: { clinicianId: ClinicianId.make("clin-brandt"), role: "physician" } };
    expect(verifyRecordVersion(t.node.crypto, received.version, org?.publicKey)).toBe(true);
    expect(
      verifyRecordVersion(
        t.node.crypto,
        { ...received.version, header: { ...received.version.header, body: forged } },
        org?.publicKey,
      ),
    ).toBe(false);

    const events = await t.node.runEffect(orgRead(ORG, listAudit(ORG)));
    expect(events.filter((e) => e.type === "record-signed-off")).toEqual([]);
    expect(events.find((e) => e.type === "report-filed")?.actor).toEqual({ kind: "system", id: sourceId });
  });

  const { sensitivity: _, ...unstated } = report();
  const hivObservation = [{ name: "HIV", valueText: "Reactive", code: HIV }];
  it.each<[string, Partial<ExternalReport>, string[]]>([
    ["nothing for an ordinary test without stated labels", unstated, []],
    ["the label its code suggests", { ...unstated, result: { ...unstated.result, code: HIV } }, ["hiv-sti"]],
    [
      "the label a single observation suggests",
      { ...unstated, result: { ...unstated.result, observations: hivObservation } },
      ["hiv-sti"],
    ],
    [
      "suggested labels beside the stated ones",
      report({ result: { ...report().result, code: HIV } }),
      ["genetic", "hiv-sti"],
    ],
  ])("is filed with %s", async (_name, { orderId: _unset, ...change }, labels) => {
    const code = change.result?.code ?? POTASSIUM;
    const payload = { ...report(change), orderId: (await placeLabOrder(t, subject, code)).orderId };
    await deliver("sensitivity" in change ? payload : { ...payload, sensitivity: [] });
    expect(await held()).toEqual([]);
    expect((await chart()).records.map((r) => [...r.header.body.labels].sort())).toEqual([labels]);
  });

  it("is filed when only the spelling of the name differs", async () => {
    await deliver(report({ patient: { ...PATIENT, displayName: "REPORTED, Lén’a" } }));
    expect(await held()).toEqual([]);
    expect((await chart()).records).toHaveLength(1);
  });

  it("is filed once however often it is delivered", async () => {
    const first = await deliver(report());
    t.clock.advance(60_000);
    expect(await deliver(report())).toEqual(first);
    expect((await chart()).records).toHaveLength(1);
    expect(await held()).toEqual([]);
  });

  it("reaches the patient at once whatever the clinic's imaging policy, and waits where a physician holds its order", async () => {
    await admin().terminology.putClinicalSettings({
      payload: {
        terminologyRegion: "eu",
        unitSystem: "metric",
        imagingRelease: "clinician-review",
        imagingHoldDays: 2,
        criticalReviewMinutes: 60,
      },
    });
    const wallet = await linkedWallet();
    const held = await placeLabOrder(t, subject, POTASSIUM);
    const hold = await holdOrder(held.orderId);
    await deliver(report());
    await deliver(report({ reportId: "R-2", orderId: held.orderId, ...potassium(5) }));
    await wallet.sync();
    expect(values(wallet)).toEqual([6.9]);

    // An interpretation repeats the report, so it waits too.
    const waiting = (await chart()).records.find((r) => r.content.observations?.[0]?.value === 5);
    if (!waiting) throw new Error("The held result should be on the chart");
    const draft = await interpret(waiting.header.body);
    await physician().clinician.signOffDraft({
      params: { draftId: draft.id },
      payload: { expectedRevision: draft.revision },
    });
    await wallet.sync();
    expect(values(wallet)).toEqual([6.9]);
    await physician().encounters.liftResultHold({ params: { id: hold.id } });
    await wallet.sync();
    expect(wallet.records().map((r) => r.version.content.title)).toContain("Interpretation");
    expect(values(wallet)).toEqual(expect.arrayContaining([5, 6.9]));
  });
});

const orderStatus = async () =>
  (await physician().labOrders.listForVisit({ params: { encounterId } })).orders.find((o) => o.id === orderId)?.status;

/** A later version of `report()`, issued `hours` after it. */
const later = (hours: number, change: Partial<ExternalReport> = {}) =>
  report({ issuedAt: new Date(Date.parse(report().issuedAt) + hours * 3_600_000).toISOString(), ...change });
const potassium = (value: number): Pick<ExternalReport, "result"> => ({
  result: { ...report().result, observations: [{ name: "Potassium", value, unit: "mmol/L" }] },
});

async function otherPatient() {
  const payload = { mrn: "DEMO-8", displayName: "Otto Other", birthDate: "1971-05-06" };
  const other = (await desk().clinician.registerPatient({ payload })).subject;
  return { subject: other, orderId: (await placeLabOrder(t, other, POTASSIUM)).orderId };
}

describe("a report for a labelled order", () => {
  const HIV_STI = ["hiv-sti"] as const;
  const labelsOnChart = async () =>
    (await chart()).records
      .map((r) => r.header.body)
      .filter((body) => isExternalAuthor(body.author))
      .map((body) => [...body.labels]);

  it.each<[string, Partial<ExternalReport>, string[]]>([
    ["no label", { sensitivity: [] }, ["hiv-sti"]],
    ["another label", { sensitivity: ["genetic"] }, ["genetic", "hiv-sti"]],
  ])("keeps the order's label when the laboratory states %s, also once corrected", async (_name, stated, labels) => {
    ({ orderId } = await placeLabOrder(t, subject, POTASSIUM, HIV_STI));
    await deliver(report({ orderId, ...stated }));
    expect(await labelsOnChart()).toEqual([labels]);
    await deliver(later(1, { orderId, status: "corrected", sensitivity: [] }));
    expect(await held()).toEqual([]);
    expect(await labelsOnChart()).toEqual([labels, labels]);
  });

  it("keeps the order's label when a physician attaches it", async () => {
    ({ orderId } = await placeLabOrder(t, subject, POTASSIUM, HIV_STI));
    const { id } = await deliver(report({ orderId, patient: { ...PATIENT, displayName: "Lena Married" } }));
    expect(await labelsOnChart()).toEqual([]);
    await physician().reports.attachHeld({ params: { id }, payload: { subject, orderId, note: "Married in May" } });
    expect(await labelsOnChart()).toEqual([["genetic", "hiv-sti"]]);
  });

  it("gets a label added to the visit after the order was placed", async () => {
    const params = { encounterId };
    const { revision, documentation } = await physician().encounters.get({ params });
    await deliver(report({ status: "partial", sensitivity: [] }));
    await physician().encounters.saveDocumentation({
      params,
      payload: { expectedRevision: revision, documentation: { ...documentation, labels: HIV_STI } },
    });
    await deliver(later(1, { sensitivity: [] }));
    expect((await labelsOnChart()).sort()).toEqual([[], ["hiv-sti"]]);
  });
});

describe("a report's later versions", () => {
  it("replace a partial report, complete its order and keep what each corrected", async () => {
    const wallet = await linkedWallet();
    await deliver(report({ status: "partial", ...potassium(4.1) }));
    expect(await orderStatus()).toBe("placed");
    await deliver(later(1, { sensitivity: [] }));
    expect(await orderStatus()).toBe("resulted");
    t.clock.advance(1000);
    await deliver(later(2, { status: "corrected", ...potassium(5) }));
    // Repeats of what was already filed change nothing.
    await deliver(later(1, { sensitivity: [] }));
    expect(await held()).toEqual([]);

    const { records, summary } = await chart();
    const versions = records.map((r) => r.header.body);
    expect(new Set(versions.map((v) => v.recordId)).size).toBe(1);
    const values = (status: string) =>
      records
        .filter(({ header: { body } }) => isExternalAuthor(body.author) && body.author.status === status)
        .map((r) => r.content.observations?.[0]?.value);
    expect(["partial", "final", "corrected"].map(values)).toEqual([[4.1], [6.9], [5]]);
    // The laboratory's label stays, although later versions leave it out.
    expect(versions.map((v) => v.labels)).toEqual(Array(3).fill(["genetic"]));
    expect(summary.recentResults).toMatchObject([{ reportedBy: { status: "corrected" } }]);
    await wallet.sync();
    expect(wallet.records().map((r) => r.version.content.observations?.[0]?.value)).toEqual([5]);
    expect(await orderStatus()).toBe("resulted");
  });

  it.each<[string, () => ExternalReport[]]>([
    ["an older version arrives late", () => [later(2), later(1, { status: "partial" })]],
    ["a complete report changes without being called a correction", () => [report(), later(1, potassium(5))]],
    ["a correction is not issued later", () => [report(), report({ status: "corrected", ...potassium(5) })]],
  ])("are held when %s", async (_name, versions) => {
    for (const version of versions()) await deliver(version);
    expect((await held()).map((r) => r.reasons.at(-1))).toEqual(["report-changed"]);
    expect((await chart()).records).toHaveLength(1);
  });

  it("are held while an earlier version is held", async () => {
    await deliver(report({ patient: { ...PATIENT, displayName: "Lena Married" } }));
    t.clock.advance(1000);
    await deliver(later(1, { status: "corrected" }));
    expect((await held()).map((r) => r.reasons)).toEqual([["patient-name-differs"], ["report-changed"]]);
  });

  it("are held once another report completed the order", async () => {
    await deliver(report({ status: "partial" }));
    await deliver(report({ reportId: "R-2" }));
    await deliver(later(1));
    expect((await held()).map((r) => [r.reportId, ...r.reasons])).toEqual([["R-1", "order-already-resulted"]]);
  });

  it("follow a released partial report to the patient, unless a physician holds them", async () => {
    const wallet = await linkedWallet();
    await deliver(report({ status: "partial", ...potassium(4.1) }));
    await physician().encounters.holdResults({
      params: { subject },
      payload: { target: { kind: "patient" }, reason: "Will call them first" },
    });
    await deliver(later(1));
    await wallet.sync();
    expect(values(wallet)).toEqual([6.9]);

    const hold = await holdOrder(orderId);
    await deliver(later(2, { status: "corrected", ...potassium(5) }));
    await wallet.sync();
    expect(values(wallet)).toEqual([6.9]);
    await physician().encounters.liftResultHold({ params: { id: hold.id } });
    await wallet.sync();
    expect(values(wallet)).toEqual([5]);
  });

  const statuses = async () =>
    (await chart()).records.flatMap(({ header: { body }, content }) =>
      isExternalAuthor(body.author) ? [[body.author.status, content.observations?.[0]?.value]] : [],
    );

  it("show a cancelled result as cancelled at once, on the chart and in the app", async () => {
    const wallet = await linkedWallet();
    await deliver(report());
    await wallet.sync();
    t.clock.advance(1000);
    const nothing = { ...report().result, observations: [] };
    await deliver(later(1, { status: "cancelled", result: nothing }));
    expect(await held()).toEqual([]);
    // The withdrawn value stays readable, but it is no longer a finding to quote or act on.
    expect((await statuses()).sort()).toEqual([
      ["cancelled", 6.9],
      ["final", 6.9],
    ]);
    const { summary } = await chart();
    expect(summary.recentResults).toMatchObject([{ abnormal: false, reportedBy: { status: "cancelled" } }]);
    expect(summary.smartVersions?.[".results"]).toEqual([]);
    await wallet.sync();
    expect(wallet.records().map((r) => r.version.header.body.author)).toMatchObject([{ status: "cancelled" }]);
    expect(values(wallet)).toEqual([6.9]);
    // The order has no result now, so its owner still follows it and the laboratory can report again.
    expect(await orderStatus()).toBe("placed");
    t.clock.advance(1000);
    await deliver(later(2, { status: "corrected", ...potassium(4.4) }));
    expect(await held()).toEqual([]);
    await wallet.sync();
    expect(values(wallet)).toEqual([4.4]);
    expect(await orderStatus()).toBe("resulted");
  });

  it("do not tell the patient about a cancelled result they never had", async () => {
    const wallet = await linkedWallet();
    const hold = await holdOrder(orderId);
    await deliver(report());
    await deliver(later(1, { status: "cancelled" }));
    await wallet.sync();
    expect(wallet.records()).toEqual([]);
    await physician().encounters.liftResultHold({ params: { id: hold.id } });
    await wallet.sync();
    expect(wallet.records().map((r) => r.version.header.body.author)).toMatchObject([{ status: "cancelled" }]);
  });

  it("reach a patient who has the result when they cancel it, whatever is held, without the held values", async () => {
    // The clock stands still, so only the clinic tells which version is later.
    const wallet = await linkedWallet();
    await deliver(report({ status: "partial", ...potassium(4.1) }));
    await wallet.sync();
    const hold = await holdOrder(orderId);
    await deliver(later(1));
    await deliver(later(2, { status: "cancelled" }));
    await wallet.sync();
    expect(wallet.records().map((r) => r.version.header.body.author)).toMatchObject([{ status: "cancelled" }]);
    expect(values(wallet)).toEqual([4.1]);
    expect(await physician().encounters.liftResultHold({ params: { id: hold.id } })).toEqual({ released: [] });
    await wallet.sync();
    expect(values(wallet)).toEqual([4.1]);
    expect((await statuses()).sort()).toEqual([
      ["cancelled", 4.1],
      ["final", 6.9],
      ["partial", 4.1],
    ]);

    // Again, so that the app misses two versions.
    await holdOrder(orderId);
    await deliver(later(3, { status: "corrected", ...potassium(5) }));
    await deliver(later(4, { status: "cancelled" }));
    await wallet.sync();
    expect(values(wallet)).toEqual([4.1]);
  });

  it("count no cancellation that a physician rejected", async () => {
    await deliver(report());
    const unsure = await deliver(later(5, { status: "cancelled", orderId: "unknown" }));
    await physician().reports.rejectHeld({ params: { id: unsure.id }, payload: { note: "Another order" } });
    await deliver(later(3, { status: "corrected", ...potassium(5) }));
    expect(await held()).toEqual([]);
    expect((await statuses()).map(([status]) => status).sort()).toEqual(["corrected", "final"]);
  });

  it("change nothing when they repeat a cancellation or are older than it", async () => {
    await deliver(report());
    await deliver(later(1, { status: "cancelled" }));
    await physician().reports.acknowledge({
      params: { id: (await nurse().reports.unreviewed()).results[0]?.id ?? "" },
      payload: {},
    });
    await deliver(later(4, { status: "cancelled" }));
    const unsure = await deliver(later(5, { status: "cancelled", orderId: "unknown" }));
    await physician().reports.attachHeld({
      params: { id: unsure.id },
      payload: { subject, orderId, note: "Same report" },
    });
    expect((await nurse().reports.unreviewed()).results).toEqual([]);
    expect((await statuses()).map(([status]) => status).sort()).toEqual(["cancelled", "final"]);
    await deliver(later(3, { status: "corrected", ...potassium(5) }));
    expect((await held()).map((r) => r.reasons)).toEqual([["report-changed"]]);
    expect(await orderStatus()).toBe("placed");
  });

  it("cancel a result a physician matched by hand, and wait for one when they name another patient or order", async () => {
    const wallet = await linkedWallet();
    const unknown = { patient: { ...PATIENT, mrn: "DEMO-7O", displayName: "Lena Married" }, orderId: "unknown" };
    const first = await deliver(report(unknown));
    await wallet.sync();
    expect(wallet.records()).toEqual([]);
    await physician().reports.attachHeld({
      params: { id: first.id },
      payload: { subject, orderId, note: "Confirmed by telephone" },
    });
    await wallet.sync();
    expect(values(wallet)).toEqual([6.9]);

    const unsure = await deliver(later(1, { status: "cancelled", orderId: "unknown" }));
    expect(await statuses()).toEqual([["final", 6.9]]);
    await physician().reports.attachHeld({
      params: { id: unsure.id },
      payload: { subject, orderId, note: "Same report" },
    });
    expect((await statuses()).map(([status]) => status).sort()).toEqual(["cancelled", "final"]);
    await deliver(later(2, { ...unknown, status: "cancelled" }));
    expect(await held()).toEqual([]);
    expect(await orderStatus()).toBe("placed");
  });

  it("keep a held report from being filed once the laboratory cancelled it", async () => {
    const named = { patient: { ...PATIENT, displayName: "Lena Married" } };
    const first = await deliver(report(named));
    const cancellation = await deliver(later(1, { ...named, status: "cancelled" }));
    const attach = () =>
      physician().reports.attachHeld({ params: { id: first.id }, payload: { subject, orderId, note: "Same person" } });
    await expect(attach()).rejects.toMatchObject({ status: 409 });
    await physician().reports.rejectHeld({
      params: { id: cancellation.id },
      payload: { note: "Sent by mistake, says the laboratory" },
    });
    await attach();
    expect(await statuses()).toEqual([["final", 6.9]]);
  });
});

it("holds a second complete report for an order, and one for a cancelled order or visit", async () => {
  await deliver(report());
  await deliver(report({ reportId: "R-2" }));
  const cancelled = await placeLabOrder(t, subject, POTASSIUM);
  await physician().labOrders.cancel({ params: { orderId: cancelled.orderId }, payload: { reason: "Not needed" } });
  await deliver(report({ reportId: "R-3", orderId: cancelled.orderId }));
  const abandoned = await placeLabOrder(t, subject, POTASSIUM);
  const params = { encounterId: abandoned.encounterId };
  const { revision } = await physician().encounters.get({ params });
  await physician().encounters.cancel({ params, payload: { expectedRevision: revision, reason: "Left" } });
  await deliver(report({ reportId: "R-4", orderId: abandoned.orderId }));
  expect((await held()).map((r) => [r.reportId, r.owner?.clinicianId, ...r.reasons])).toEqual([
    ["R-2", "clin-brandt", "order-already-resulted"],
    ["R-3", "clin-brandt", "order-cancelled"],
    ["R-4", "clin-brandt", "order-flagged"],
  ]);
  expect((await chart()).records).toHaveLength(1);
});

describe("a report of uncertain provenance", () => {
  const named = (displayName: string) => ({ patient: { ...PATIENT, displayName } });
  it.each<[string, Partial<ExternalReport>, string[]]>([
    ["an unregistered laboratory", { author: { organization: "Other Lab" } }, ["unknown-author"]],
    ["another birth date", { patient: { ...PATIENT, birthDate: "1980-04-03" } }, ["patient-not-matched"]],
    ["another record number", { patient: { ...PATIENT, mrn: "DEMO-8" } }, ["patient-not-matched"]],
    ["another name", named("Lena Married"), ["patient-name-differs"]],
    ["another vowel sign in the name", named("Lena कि Reported"), ["patient-name-differs"]],
    ["an order the clinic does not know", { orderId: "TW-9" }, ["order-not-matched"]],
    ["another test than the one ordered", { result: { ...report().result, code: HIV } }, ["order-not-matched"]],
    ["a correction of a report that never arrived", { status: "corrected" }, ["earlier-report-missing"]],
    [
      "a test the laboratory cancelled",
      { status: "cancelled", result: { ...report().result, observations: [] } },
      ["cancelled-by-laboratory"],
    ],
  ])("is held for %s, and reaches neither the chart nor the wallet", async (_name, change, reasons) => {
    const wallet = await linkedWallet();
    await deliver(report(change));
    await wallet.sync();
    expect((await held()).map((r) => r.reasons)).toEqual([reasons]);
    expect((await chart()).records).toEqual([]);
    expect(wallet.records()).toEqual([]);
    // Nothing about it reaches the patient's activity either.
    expect(wallet.activity().filter((e) => e.type.startsWith("report-"))).toEqual([]);
    expect(await orderStatus()).toBe("placed");
  });

  it("is held for no order, a draft, and another patient's order", async () => {
    const { orderId: _, ...unordered } = report({ reportId: "R-none" });
    await deliver(unordered);
    const { id: drafted } = await physician().labOrders.draft({
      params: { encounterId },
      payload: {
        submissionId: crypto.randomUUID(),
        title: "Potassium",
        code: POTASSIUM,
        instructions: "None",
        diagnoses: [{ system: "http://hl7.org/fhir/sid/icd-10-cm", code: "I10" }],
        expectedBy: t.clock.now().toISOString().slice(0, 10),
      },
    });
    await deliver(report({ reportId: "R-draft", orderId: drafted }));
    const other = await otherPatient();
    await deliver(report({ reportId: "R-other", orderId: other.orderId }));
    expect((await held()).map((r) => r.reasons)).toEqual(Array(3).fill(["order-not-matched"]));
    expect((await chart()).records).toEqual([]);
  });

  it("is held when the source changes a report it already delivered", async () => {
    await deliver(report());
    await deliver(report({ result: { ...report().result, title: "Potassium, amended" } }));
    expect((await held()).map((r) => r.reasons)).toEqual([["report-changed"]]);
    expect((await chart()).records.map((r) => r.content.title)).toEqual(["Potassium"]);
  });

  it("keeps every report exactly as received", async () => {
    const payload = report({ author: { organization: "Other Lab" } });
    await deliver(payload);
    const change = (statement: string) =>
      t.node.runEffect(
        orgRead(
          ORG,
          Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement)),
        ),
      );
    const stored = rowsOf({ report: Schema.String })(
      await change("SELECT convert_from(report_bytes, 'UTF8') AS report FROM external_reports"),
    );
    expect(stored.map((row) => JSON.parse(row.report))).toEqual([payload]);
    await expect(change("DELETE FROM external_reports")).rejects.toThrow();
  });
});

describe("resolving a held report", () => {
  const renamed = () => report({ patient: { ...PATIENT, displayName: "Lena Married" } });
  const attach = (id: string, change = {}, by = physician()) =>
    by.reports.attachHeld({ params: { id }, payload: { subject, orderId, note: "Married in May", ...change } });
  const reject = (id: string, by = physician()) =>
    by.reports.rejectHeld({ params: { id }, payload: { note: "Not ours" } });
  const retract = (recordId: RecordId, versionId?: VersionId) =>
    physician().encounters.retractRecord({
      params: { recordId },
      payload: versionId
        ? { status: "entered-in-error", versionId, reason: "Mistake" }
        : { status: "retracted-wrong-patient", reason: "Mistake" },
    });

  it("is for a physician of the clinic, and is audited with the report they read", async () => {
    const { id } = await deliver(renamed());
    for (const staff of [nurse(), desk(), admin()]) {
      await expect(staff.reports.heldReport({ params: { id } })).rejects.toMatchObject({ status: 403 });
      await expect(attach(id, {}, staff)).rejects.toMatchObject({ status: 403 });
      await expect(reject(id, staff)).rejects.toMatchObject({ status: 403 });
    }
    const elsewhere = t.clinician("dev-okafor");
    await expect(elsewhere.reports.heldReport({ params: { id } })).rejects.toMatchObject({ status: 404 });
    await expect(attach(id, {}, elsewhere)).rejects.toMatchObject({ status: 404 });
    expect((await physician().reports.heldReport({ params: { id } })).report).toEqual(renamed());

    const wallet = await linkedWallet();
    const { versionId } = await attach(id);
    await wallet.sync();
    expect(wallet.records().map((r) => r.version.header.body.versionId)).toEqual([versionId]);
    const [filed] = (await chart()).records;
    expect(filed?.header.body.author).toMatchObject({ kind: "external", organization: LAB, source: { id: sourceId } });
    expect(await orderStatus()).toBe("resulted");
    expect(await held()).toEqual([]);
    for (const again of [attach(id), reject(id)]) await expect(again).rejects.toMatchObject({ status: 409 });

    const events = await t.node.runEffect(orgRead(ORG, listAudit(ORG)));
    const actor = { kind: "clinician", id: "clin-brandt" };
    expect(events.filter((e) => e.type === "held-report-viewed")).toMatchObject([{ actor, subject: null }]);
    expect(events.filter((e) => e.type === "report-resolved")).toMatchObject([
      {
        actor,
        subject: null,
        details: {
          externalReportId: id,
          decision: "attached",
          orderId,
          versionId,
          reasons: ["patient-name-differs"],
          note: "Married in May",
        },
      },
    ]);
    expect(events.find((e) => e.type === "report-filed")).toMatchObject({ actor, subject });
    expect(wallet.activity().filter((e) => e.type === "report-resolved")).toEqual([]);
  });

  it("can reject a report, which then stays off the chart when it is repeated", async () => {
    const { id } = await deliver(renamed());
    await reject(id);
    await deliver(renamed());
    expect(await held()).toEqual([]);
    expect((await chart()).records).toEqual([]);
    expect(await orderStatus()).toBe("placed");
  });

  it("refuses a patient the order is not for, and a report without a result", async () => {
    const { id } = await deliver(renamed());
    const other = await otherPatient();
    await expect(attach(id, { orderId: other.orderId })).rejects.toMatchObject({ status: 409 });
    await expect(attach(id, { subject: other.subject })).rejects.toMatchObject({ status: 409 });
    const cancelled = await deliver(report({ reportId: "R-2", status: "cancelled" }));
    await expect(attach(cancelled.id)).rejects.toMatchObject({ status: 409 });
    expect((await chart()).records).toEqual([]);
  });

  it("extends the filed report, but never with an older version", async () => {
    const first = await filed();
    const renamedLater = later(2, { status: "corrected", patient: renamed().patient });
    const newer = await deliver(renamedLater);
    const older = await deliver(later(1, potassium(5)));
    expect(await attach(newer.id)).toMatchObject({ recordId: first.recordId });
    await expect(attach(older.id)).rejects.toMatchObject({ status: 409 });
    expect((await chart()).records).toHaveLength(2);
  });

  it("files a result that came for a cancelled order without reviving the order", async () => {
    await physician().labOrders.cancel({ params: { orderId }, payload: { reason: "Not needed" } });
    const { id } = await deliver(report());
    await attach(id);
    expect((await chart()).records.filter((r) => isExternalAuthor(r.header.body.author))).toHaveLength(1);
    expect(await orderStatus()).toBe("cancelled");
  });

  it("starts again once the record is retracted, for the order too", async () => {
    const other = await otherPatient();
    const { id } = await deliver(renamed());
    const wrong = await attach(id, other);
    await expect(attach(id)).rejects.toMatchObject({ status: 409 });
    await retract(wrong.recordId);
    expect((await held()).map((r) => [r.orderId, ...r.reasons])).toEqual([
      [other.orderId, "patient-name-differs", "filing-withdrawn"],
    ]);
    const waiting = (await physician().labOrders.outstanding()).orders.map((o) => o.id);
    expect(waiting).toEqual(expect.arrayContaining([orderId, other.orderId]));

    const right = await attach(id);
    expect(right.recordId).not.toBe(wrong.recordId);
    expect((await chart()).records.map((r) => r.header.body.versionId)).toEqual([right.versionId]);
    await retract(right.recordId, right.versionId);
    expect(await orderStatus()).toBe("placed");
    expect(await held()).toHaveLength(1);
  });
});

describe("the review of a result", () => {
  const MINUTE = 60_000;
  const reviews = async () => (await chart()).resultReviews;
  const basket = async () => (await nurse().reports.unreviewed()).results;
  const acknowledge = (id: string, as = physician(), payload: ResultAcknowledgement = {}) =>
    as.reports.acknowledge({ params: { id }, payload });
  /** The nurse becomes a second physician of the clinic, who covers for the first. */
  const addColleague = () =>
    admin().practice.updateStaff({
      params: { id: ClinicianId.make("clin-moreau") },
      payload: { role: "physician", active: true, previousRole: "nurse", previousActive: true },
    });
  const firstReview = async () => {
    const [review] = await basket();
    if (!review) throw new Error("A review should be open");
    return review;
  };

  it("is for the ordering physician, and for every physician once a critical result is overdue", async () => {
    await deliver(report());
    const review = await firstReview();
    expect(review).toMatchObject({
      reason: "reported",
      physician: { clinicianId: "clin-brandt" },
      patient: { subject },
      dueAt: new Date(t.clock.now().getTime() + 60 * MINUTE).toISOString(),
      escalated: false,
    });
    await expect(acknowledge(review.id, nurse())).rejects.toMatchObject({ status: 403 });
    await expect(acknowledge(review.id, t.clinician("dev-okafor"))).rejects.toMatchObject({ status: 404 });
    await expect(admin().reports.unreviewed()).rejects.toMatchObject({ status: 403 });

    await addColleague();
    t.clock.advance(60 * MINUTE - 1);
    expect(await firstReview()).toMatchObject({ escalated: false });
    t.clock.advance(1);
    expect(await firstReview()).toMatchObject({ escalated: true, physician: { clinicianId: "clin-brandt" } });

    const at = t.clock.now().toISOString();
    const done = await acknowledge(review.id, nurse());
    expect(done).toMatchObject({ open: false, escalated: false, reviewed: { by: { clinicianId: "clin-moreau" }, at } });
    expect(await basket()).toEqual([]);
    expect(await orderStatus()).toBe("reviewed");
    t.clock.advance(MINUTE);
    expect(await acknowledge(review.id, nurse())).toEqual(done);
    await expect(acknowledge(review.id)).rejects.toMatchObject({ status: 409 });
    const events = await t.node.runEffect(orgRead(ORG, listAudit(ORG)));
    expect(events.filter((e) => e.type === "result-acknowledged")).toMatchObject([
      {
        at,
        actor: { kind: "clinician", id: "clin-moreau" },
        subject,
        details: { orderId, versionId: review.versionId },
      },
    ]);
  });

  it("starts again when the laboratory corrects or cancels the result, whatever was acknowledged before", async () => {
    await deliver(report());
    const first = await firstReview();
    const interpretation = await interpret(first);
    await physician().clinician.signOffDraft({
      params: { draftId: interpretation.id },
      payload: { expectedRevision: interpretation.revision },
    });
    await acknowledge(first.id);

    // The corrected value is normal, but someone may have treated the critical one.
    t.clock.advance(MINUTE);
    await deliver(later(1, { status: "corrected", ...potassium(4.1) }));
    const second = await firstReview();
    expect(second).toMatchObject({ reason: "corrected", dueAt: expect.any(String) });
    expect(second.versionId).not.toBe(first.versionId);
    expect(await orderStatus()).toBe("resulted");
    await acknowledge(first.id);
    expect(await firstReview()).toEqual(second);

    // Nobody has reviewed the correction yet, so its deadline stands.
    t.clock.advance(MINUTE);
    await deliver(later(2, { status: "cancelled" }));
    const third = await firstReview();
    expect(third).toMatchObject({ reason: "cancelled", dueAt: second.dueAt });
    await expect(acknowledge(second.id)).rejects.toMatchObject({ status: 409 });
    expect(await basket()).toEqual([third]);
    await acknowledge(third.id);
    // There is no result any more, so the order keeps its owner until they cancel it or another result comes.
    expect(await orderStatus()).toBe("placed");

    expect((await reviews()).map((r) => [r.reason, r.open, r.reviewed?.by.clinicianId])).toEqual([
      ["reported", false, "clin-brandt"],
      ["corrected", false, undefined],
      ["cancelled", false, "clin-brandt"],
    ]);
    const signed = (await chart()).records.find((r) => r.content.interprets);
    expect(signed?.content.interprets?.versionId).toBe(first.versionId);
  });

  it("ignores a cancellation that is out of date or about another patient", async () => {
    await deliver(later(2));
    await acknowledge((await firstReview()).id);
    await deliver(later(1, { status: "cancelled" }));
    expect(await basket()).toEqual([]);
    await otherPatient();
    const other = { mrn: "DEMO-8", displayName: "Otto Other", birthDate: "1971-05-06" };
    await deliver(later(9, { status: "cancelled", patient: other }));
    expect(await basket()).toEqual([]);

    await deliver(later(5, { status: "cancelled" }));
    await acknowledge((await firstReview()).id);
    await deliver(later(4, { status: "cancelled" }));
    expect(await basket()).toEqual([]);
  });

  it("neither releases the result to the patient nor waits for its release", async () => {
    await admin().terminology.putClinicalSettings({
      payload: {
        terminologyRegion: "eu",
        unitSystem: "metric",
        imagingRelease: "immediate",
        imagingHoldDays: 2,
        criticalReviewMinutes: 5,
      },
    });
    const wallet = await linkedWallet();
    const shown = () => wallet.records().map((r) => r.version.header.body.versionId);
    const hold = await holdOrder(orderId);
    await deliver(report());
    const first = await firstReview();
    expect(Date.parse(first.dueAt ?? "") - t.clock.now().getTime()).toBe(5 * MINUTE);
    await acknowledge(first.id);
    await wallet.sync();
    expect(shown()).toEqual([]);

    await physician().encounters.liftResultHold({ params: { id: hold.id } });
    await deliver(later(1, { status: "corrected", ...potassium(4.1) }));
    await wallet.sync();
    const second = await firstReview();
    expect(shown()).toEqual([second.versionId]);
    expect(second).toMatchObject({ open: true, reviewed: null });
  });

  it("counts the time a critical report was held, and is anyone's when its physician has left", async () => {
    const { id } = await deliver(report({ patient: { ...PATIENT, displayName: "Lena Newname" } }));
    const [waiting] = await held();
    const dueAt = new Date(t.clock.now().getTime() + 60 * MINUTE).toISOString();
    expect(waiting).toMatchObject({ id, dueAt });
    t.clock.advance(10 * MINUTE);
    await addColleague();
    await nurse().reports.attachHeld({ params: { id }, payload: { subject, orderId, note: "Name confirmed" } });
    expect(await firstReview()).toMatchObject({ dueAt, escalated: false });
    await admin().practice.updateStaff({
      params: { id: ClinicianId.make("clin-brandt") },
      payload: { role: "physician", active: false, previousRole: "physician", previousActive: true },
    });
    expect(await firstReview()).toMatchObject({ physician: null, escalated: true });
  });

  it("ends when the result is retracted, and its order waits again", async () => {
    const { recordId } = await filed();
    await physician().encounters.retractRecord({
      params: { recordId },
      payload: { status: "retracted-wrong-patient", reason: "Another patient's sample" },
    });
    expect(await basket()).toEqual([]);
    expect(await reviews()).toEqual([]);
    expect(await orderStatus()).toBe("placed");
  });
});

describe("what a physician does with a review", () => {
  const MOREAU = ClinicianId.make("clin-moreau");
  const followUp = { ownerId: MOREAU, instructions: "Book a repeat test", dueOn: "2026-06-20" };
  const review = async () => {
    const [found] = (await nurse().reports.unreviewed()).results;
    if (!found) throw new Error("A review should be open");
    return found;
  };
  const acknowledge = (id: string, payload: ResultAcknowledgement, as = physician()) =>
    as.reports.acknowledge({ params: { id }, payload });
  const followUps = async () => (await chart()).followUps;
  const waiting = async () => (await nurse().reports.followUps()).followUps;
  const notes = async () => (await chart()).records.filter((r) => r.content.interprets);
  const correctNote = ({ header: { body }, content }: ChartRecord, text: string) =>
    physician().encounters.correctRecord({
      params: { recordId: body.recordId },
      payload: { expectedVersionId: body.versionId, content: { ...content, text }, labels: [], reason: "Clearer" },
    });
  const attempt = (id: string, outcome: "reached" | "no-answer", submissionId = crypto.randomUUID(), as = nurse()) =>
    as.reports.recordContact({ params: { id }, payload: { submissionId, method: "phone", outcome } });
  const later = (hours: number, change: Partial<ExternalReport>) =>
    report({ issuedAt: new Date(Date.parse(report().issuedAt) + hours * 3_600_000).toISOString(), ...change });
  const fixed = {
    status: "corrected" as const,
    result: { ...report().result, observations: [{ name: "Potassium", value: 4.1, unit: "mmol/L" }] },
  };

  it("is saved once however often it is sent, and reaches the patient's app", async () => {
    const wallet = await linkedWallet();
    await deliver(report());
    const { id, versionId, recordId } = await review();
    const decision = { note: { text: "Please come in today." }, followUp };
    const done = await acknowledge(id, decision);
    t.clock.advance(1000);
    expect(await acknowledge(id, decision)).toEqual(done);
    await expect(acknowledge(id, { ...decision, note: { text: "Other" } })).rejects.toMatchObject({ status: 409 });
    await expect(acknowledge(id, {})).rejects.toMatchObject({ status: 409 });

    const [note, ...others] = await notes();
    expect(others).toEqual([]);
    expect(note?.header.body).toMatchObject({
      author: { clinicianId: "clin-brandt", role: "physician" },
      labels: ["genetic"],
    });
    expect(note?.content).toEqual({
      title: "Note: Potassium",
      text: "Please come in today.",
      interprets: { recordId, versionId },
    });
    await wallet.sync();
    await wallet.sync();
    const received = wallet.records().filter((r) => r.version.content.interprets);
    expect(received.map((r) => r.version.header.body)).toEqual([note?.header.body]);
    expect(await followUps()).toMatchObject([
      { kind: "task", instructions: followUp.instructions, dueOn: "2026-06-20", owner: { clinicianId: MOREAU } },
    ]);
  });

  it("is saved entirely or not at all, and only by a physician for an active clinical owner", async () => {
    await deliver(report());
    const { id } = await review();
    const decision = { note: { text: "All good." }, followUp };
    for (const staff of [nurse(), desk(), admin()])
      await expect(acknowledge(id, decision, staff)).rejects.toMatchObject({ status: 403 });
    for (const ownerId of ["clin-desk", "clin-okafor", "nobody"].map((x) => ClinicianId.make(x))) {
      await expect(acknowledge(id, { ...decision, followUp: { ...followUp, ownerId } })).rejects.toMatchObject({
        status: 422,
      });
      await expect(acknowledge(id, { note: { text: "Hi", contactOwnerId: ownerId } })).rejects.toMatchObject({
        status: 422,
      });
    }
    expect(await review()).toMatchObject({ id, open: true });
    expect(await notes()).toEqual([]);
    expect(await followUps()).toEqual([]);
    for (const staff of [desk(), admin()]) {
      await expect(staff.reports.followUps()).rejects.toMatchObject({ status: 403 });
      await expect(staff.practice.careTeam()).rejects.toMatchObject({ status: 403 });
    }
    expect((await nurse().practice.careTeam()).staff.map((s) => s.clinicianId)).toContain(MOREAU);
  });

  it("follows the hold on the result, and is flagged when the result changes", async () => {
    const wallet = await linkedWallet();
    const shown = () => wallet.records().map((r) => r.version.content.text);
    const hold = await holdOrder(orderId);
    await deliver(report());
    const first = await review();
    await acknowledge(first.id, { note: { text: "High." } });
    await wallet.sync();
    expect(shown()).toEqual([]);
    await physician().encounters.liftResultHold({ params: { id: hold.id } });
    await wallet.sync();
    expect(shown().sort()).toEqual(["High.", undefined]);

    await deliver(later(1, fixed));
    expect(await waiting()).toMatchObject([
      { kind: "outdated-note", patient: { subject }, owner: { clinicianId: "clin-brandt" } },
    ]);
    const [flag] = await waiting();
    const close = (as = physician(), note = "Called them") =>
      as.reports.closeFollowUp({ params: { id: flag?.id ?? "" }, payload: { note } });
    await expect(close(nurse())).rejects.toMatchObject({ status: 403 });
    // Reviewing the correction does not settle what the patient was told.
    t.clock.advance(1000);
    await acknowledge((await review()).id, {});
    expect(await waiting()).toHaveLength(1);
    const closed = await close();
    expect(closed.closed).toMatchObject({ by: { clinicianId: "clin-brandt" }, note: "Called them" });
    expect(await close()).toEqual(closed);
    await expect(close(physician(), "Something else")).rejects.toMatchObject({ status: 409 });

    await deliver(later(2, { status: "cancelled" }));
    expect(await waiting()).toMatchObject([{ kind: "outdated-note" }]);
    await acknowledge((await review()).id, { note: { text: "The laboratory withdrew it." } });
    expect(await waiting()).toEqual([]);
    // Signed as it was: the flag changes nothing in the note.
    expect((await notes()).map((n) => n.content.text).sort()).toEqual(["High.", "The laboratory withdrew it."]);
  });

  it("flags a note about a report that is taken off the chart, unless it was about another patient", async () => {
    await linkedWallet();
    const about = await filed();
    await acknowledge((await review()).id, { note: { text: "High." } });
    await physician().encounters.retractRecord({
      params: { recordId: about.recordId },
      payload: { status: "entered-in-error", versionId: about.versionId, reason: "Typed wrong" },
    });
    expect(await waiting()).toMatchObject([{ kind: "outdated-note" }]);
    await physician().encounters.retractRecord({
      params: { recordId: about.recordId },
      payload: { status: "retracted-wrong-patient", reason: "Another patient's" },
    });
    expect(await waiting()).toEqual([]);
    expect(await followUps()).toEqual([]);
  });

  it("is told to a patient without the app by staff, who record each attempt once", async () => {
    await deliver(report());
    await acknowledge((await review()).id, { note: { text: "High.", contactOwnerId: MOREAU } });
    const [contact] = await waiting();
    expect(contact).toMatchObject({ kind: "contact", owner: { clinicianId: MOREAU }, dueOn: null });
    const id = contact?.id ?? "";
    await expect(attempt(id, "reached", undefined, desk())).rejects.toMatchObject({ status: 403 });
    await expect(attempt(id, "reached", undefined, t.clinician("dev-okafor"))).rejects.toMatchObject({ status: 404 });
    const submission = crypto.randomUUID();
    await attempt(id, "no-answer", submission);
    t.clock.advance(1000);
    expect((await attempt(id, "no-answer", submission)).attempts).toHaveLength(1);
    await expect(attempt(id, "reached", submission)).rejects.toMatchObject({ status: 409 });
    const told = await attempt(id, "reached", undefined, physician());
    expect(told.attempts.map((a) => [a.outcome, a.by.clinicianId])).toEqual([
      ["no-answer", MOREAU],
      ["reached", "clin-brandt"],
    ]);
    expect(told.closed).toMatchObject({ by: { clinicianId: "clin-brandt" } });
    await expect(attempt(id, "no-answer")).rejects.toMatchObject({ status: 409 });
    expect(await waiting()).toEqual([]);

    // The patient links later and has the note too.
    const wallet = await linkedWallet();
    expect(wallet.records().map((r) => r.version.content.text)).toContain("High.");
  });

  it("is not told while the result is held, nor once the note is out of date", async () => {
    const hold = await holdOrder(orderId);
    await deliver(report());
    await acknowledge((await review()).id, { note: { text: "High." } });
    const [contact] = await waiting();
    expect(contact).toMatchObject({ kind: "contact", owner: { clinicianId: "clin-brandt" } });
    await expect(attempt(contact?.id ?? "", "reached")).rejects.toMatchObject({ status: 409 });
    await physician().encounters.liftResultHold({ params: { id: hold.id } });
    await attempt(contact?.id ?? "", "no-answer");

    await deliver(later(1, fixed));
    expect((await waiting()).map((f) => f.kind)).toEqual(["outdated-note"]);
    await expect(attempt(contact?.id ?? "", "reached")).rejects.toMatchObject({ status: 409 });
    expect((await followUps()).find((f) => f.kind === "contact")?.closed).toMatchObject({ by: null });
    await acknowledge((await review()).id, { note: { text: "Normal after all." } });
    expect((await waiting()).map((f) => f.kind)).toEqual(["contact"]);
  });

  it("never goes out if the result changes while both are held", async () => {
    const wallet = await linkedWallet();
    const hold = await holdOrder(orderId);
    await deliver(report());
    await acknowledge((await review()).id, { note: { text: "High." } });
    await deliver(later(1, fixed));
    const [old] = await notes();
    if (!old) throw new Error("The note should be on the chart");
    await correctNote(old, "Was high.");
    await acknowledge((await review()).id, { note: { text: "Normal after all." } });
    await physician().encounters.liftResultHold({ params: { id: hold.id } });
    await wallet.sync();
    expect(wallet.records().map((r) => r.version.content.text ?? "")).toEqual(
      expect.arrayContaining(["", "Normal after all."]),
    );
    expect(wallet.records()).toHaveLength(2);
    expect((await notes()).map((n) => n.content.text)).toContain("High.");
  });

  it("keeps the right contact when an older note is corrected or the note itself is retracted", async () => {
    await deliver(report());
    await acknowledge((await review()).id, { note: { text: "High." } });
    const [old] = await notes();
    if (!old) throw new Error("The note should be on the chart");
    t.clock.advance(1000);
    await deliver(later(1, fixed));
    await acknowledge((await review()).id, { note: { text: "Normal after all." } });
    const [contact] = await waiting();
    await correctNote(old, "Was high.");
    expect(await waiting()).toEqual([contact]);
    const close = (as = physician()) =>
      as.reports.closeFollowUp({ params: { id: contact?.id ?? "" }, payload: { note: "Moved abroad" } });
    await expect(close(nurse())).rejects.toMatchObject({ status: 403 });

    const current = (await notes()).find((n) => n.content.text === "Normal after all.")?.header.body;
    await physician().encounters.retractRecord({
      params: { recordId: current?.recordId ?? ("" as RecordId) },
      payload: { status: "entered-in-error", versionId: current?.versionId as VersionId, reason: "Wrong text" },
    });
    expect(await waiting()).toEqual([]);
    await expect(attempt(contact?.id ?? "", "reached")).rejects.toMatchObject({ status: 409 });
  });

  it("is anyone's once its owner has left", async () => {
    await linkedWallet();
    await deliver(report());
    await acknowledge((await review()).id, { followUp });
    await admin().practice.updateStaff({
      params: { id: MOREAU },
      payload: { role: "nurse", active: false, previousRole: "nurse", previousActive: true },
    });
    expect((await physician().reports.followUps()).followUps).toMatchObject([{ kind: "task", owner: null }]);
  });
});

describe("report sources", () => {
  it("may report for two laboratories that use the same report id", async () => {
    const both = await admin().reports.addSource({ payload: { name: "Network", authors: [LAB, "Second Lab"] } });
    await deliver(report(), both.token);
    const second = await placeLabOrder(t, subject, POTASSIUM);
    await deliver(report({ author: { organization: "Second Lab" }, orderId: second.orderId }), both.token);
    expect(await held()).toEqual([]);
    expect((await chart()).records).toHaveLength(2);
  });

  it("refuses unknown and revoked credentials, and staff ones", async () => {
    await expect(deliver(report(), "nobody")).rejects.toMatchObject({ status: 401 });
    await expect(deliver(report(), "dev-brandt")).rejects.toMatchObject({ status: 401 });
    await admin().reports.revokeSource({ params: { sourceId } });
    await expect(deliver(report())).rejects.toMatchObject({ status: 401 });
    expect(await held()).toEqual([]);
    expect((await chart()).records).toEqual([]);
  });

  it("are managed by administrators of their own clinic only", async () => {
    const payload = { name: "Mine", authors: [LAB] };
    for (const staff of [physician(), nurse(), desk()])
      await expect(staff.reports.addSource({ payload })).rejects.toMatchObject({ status: 403 });
    const harbor = t.clinician("dev-harbor-admin").reports;
    expect((await harbor.sources()).sources).toEqual([]);
    await expect(harbor.revokeSource({ params: { sourceId } })).rejects.toMatchObject({ status: 404 });
    for (const staff of [admin(), desk()]) await expect(staff.reports.held()).rejects.toMatchObject({ status: 403 });
  });

  it("cannot read the chart", async () => {
    await expect(t.clinician(token).clinician.chart({ params: { subject } })).rejects.toMatchObject({ status: 401 });
  });
});

describe("a local interpretation", () => {
  it("is a separate record that only a physician can sign, as sensitive as the report", async () => {
    const about = await filed();
    const draft = await interpret(about);
    const signature = { params: { draftId: draft.id }, payload: { expectedRevision: draft.revision } };
    for (const staff of [nurse(), desk(), admin()])
      await expect(staff.clinician.signOffDraft(signature)).rejects.toMatchObject({ status: 403 });
    const signed = (await physician().clinician.signOffDraft(signature)).header.body;
    expect(signed.author).toEqual({ clinicianId: "clin-brandt", role: "physician" });
    expect(signed.recordId).not.toBe(about.recordId);
    expect(signed.labels).toEqual(["genetic"]);
    const report = (await chart()).records.find((r) => r.header.body.versionId === about.versionId);
    expect(report?.header.body).toEqual(about);
  });

  it("must name a current outside report on the same chart", async () => {
    const own = (await signRecord(physician().clinician, subject, { category: "results", content: { title: "Own" } }))
      .header.body;
    const about = await filed();
    for (const wrong of [own, { recordId: about.recordId, versionId: own.versionId }]) {
      const draft = await interpret(wrong);
      await expect(
        physician().clinician.signOffDraft({
          params: { draftId: draft.id },
          payload: { expectedRevision: draft.revision },
        }),
      ).rejects.toMatchObject({ status: 409 });
    }
  });

  it("stays tied to its report while it is a draft", async () => {
    const draft = await interpret(await filed());
    await expect(
      nurse().clinician.updateDraft({
        params: { draftId: draft.id },
        payload: {
          expectedRevision: draft.revision,
          category: "encounters",
          labels: [],
          content: { title: "Interpretation", text: "Repeat today." },
        },
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("is withdrawn with a report filed on the wrong patient", async () => {
    const about = await filed();
    const draft = await interpret(about);
    await physician().clinician.signOffDraft({
      params: { draftId: draft.id },
      payload: { expectedRevision: draft.revision },
    });
    await interpret(about);
    await physician().encounters.retractRecord({
      params: { recordId: about.recordId },
      payload: { status: "retracted-wrong-patient", reason: "Another patient's report" },
    });
    const { records, drafts } = await chart();
    expect({ records, drafts }).toEqual({ records: [], drafts: [] });
  });
});

it("never lets a clinician rewrite an outside report under their own name", async () => {
  const about = await filed();
  await expect(
    physician().encounters.correctRecord({
      params: { recordId: about.recordId },
      payload: { expectedVersionId: about.versionId, content: { title: "Normal" }, labels: [], reason: "Looks wrong" },
    }),
  ).rejects.toMatchObject({ status: 409 });
  const { records } = await chart();
  expect(records).toHaveLength(1);
  expect(records[0]?.header.body).toEqual(about);
});
