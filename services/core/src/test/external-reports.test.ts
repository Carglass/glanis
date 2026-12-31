import type { ExternalReport } from "@glanis/api-contract";
import {
  ClinicianId,
  isExternalAuthor,
  OrganizationId,
  type RecordVersionHeader,
  type Subject,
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
import { conn, openMemoryWallet, signRecord, startTestNode, type TestNode } from "./testing";

const ORG = OrganizationId.make("org-northside");
const LAB = "Tidewater Reference Laboratory (demo)";
const PATIENT = { mrn: "DEMO-7", displayName: "Lena Reported", birthDate: "1980-04-02" };
const HIV = { system: "http://loinc.org", code: "75622-1" };

let t: TestNode;
let token: string;
let sourceId: string;
let subject: Subject;
beforeEach(async () => {
  t = await startTestNode();
  const added = await admin().reports.addSource({ payload: { name: "Exchange (demo)", authors: [LAB] } });
  token = added.token;
  sourceId = added.source.id;
  ({ subject } = await desk().clinician.registerPatient({ payload: PATIENT }));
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
  patient: PATIENT,
  issuedAt: "2026-06-01T08:00:00.000Z",
  sensitivity: ["genetic"],
  result: {
    title: "Potassium",
    code: { system: "http://loinc.org", code: "2823-3" },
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
  it.each<[string, ExternalReport, string[]]>([
    ["nothing for an ordinary test without stated labels", unstated, []],
    ["the label its code suggests", { ...unstated, result: { ...unstated.result, code: HIV } }, ["hiv-sti"]],
    [
      "the label a single observation suggests",
      report({
        sensitivity: [],
        result: { ...report().result, observations: [{ name: "HIV", valueText: "Reactive", code: HIV }] },
      }),
      ["hiv-sti"],
    ],
    [
      "suggested labels beside the stated ones",
      report({ result: { ...report().result, code: HIV } }),
      ["genetic", "hiv-sti"],
    ],
  ])("is filed with %s", async (_name, payload, labels) => {
    await deliver(payload);
    expect(await held()).toEqual([]);
    expect((await chart()).records.map((r) => [...r.header.body.labels].sort())).toEqual([labels]);
  });

  it("is filed when only the spelling of the name differs", async () => {
    await deliver(report({ patient: { ...PATIENT, displayName: "Reported, Léna" } }));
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

  it("waits for release where the clinic holds results", async () => {
    await admin().terminology.putClinicalSettings({
      payload: { terminologyRegion: "eu", unitSystem: "metric", resultRelease: "clinician-review", resultHoldDays: 2 },
    });
    const wallet = await linkedWallet();
    await deliver(report());
    await wallet.sync();
    expect((await chart()).resultHolds).toHaveLength(1);
    expect(wallet.records()).toEqual([]);
  });
});

describe("a report of uncertain provenance", () => {
  it.each<[string, ExternalReport, string[]]>([
    ["an unregistered laboratory", report({ author: { organization: "Other Lab" } }), ["unknown-author"]],
    ["another birth date", report({ patient: { ...PATIENT, birthDate: "1980-04-03" } }), ["patient-not-matched"]],
    ["another record number", report({ patient: { ...PATIENT, mrn: "DEMO-8" } }), ["patient-not-matched"]],
  ])("is held for %s, and reaches neither the chart nor the wallet", async (_name, payload, reasons) => {
    const wallet = await linkedWallet();
    await deliver(payload);
    await wallet.sync();
    expect((await held()).map((r) => r.reasons)).toEqual([reasons]);
    expect((await chart()).records).toEqual([]);
    expect(wallet.records()).toEqual([]);
    // Nothing about it reaches the patient's activity either.
    expect(wallet.activity().filter((e) => e.type.startsWith("report-"))).toEqual([]);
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

describe("report sources", () => {
  it("may report for two laboratories that use the same report id", async () => {
    const both = await admin().reports.addSource({ payload: { name: "Network", authors: [LAB, "Second Lab"] } });
    await deliver(report(), both.token);
    await deliver(report({ author: { organization: "Second Lab" } }), both.token);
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
