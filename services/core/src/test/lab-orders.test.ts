import type { DocumentationInput, LabOrderInput, LabOrderReconciliationInput } from "@glanis/api-contract";
import { ClinicianId, OrganizationId, type Subject } from "@glanis/domain";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { NodeConfig } from "../node";
import { listAudit } from "../repos/audit";
import { orgRead } from "../services/context";
import { LABORATORY, SimulatedLab } from "./replay/lab";
import { checkIn, startTestNode, type TestNode } from "./testing";

const ICD = "http://hl7.org/fhir/sid/icd-10-cm";
const HYPERTENSION = { system: ICD, code: "I10" };

let t: TestNode;
let lab: SimulatedLab;
let subject: Subject;
let encounterId: string;
beforeEach(async () => {
  lab = new SimulatedLab();
  await start({ labGateway: lab });
});
async function start(config: Partial<NodeConfig>) {
  t = await startTestNode(undefined, config);
  ({ subject } = await t.clinician("dev-desk").clinician.registerPatient({
    payload: { displayName: "Lena Ordered", birthDate: "1980-04-02", mrn: "DEMO-7" },
  }));
  encounterId = await openVisit();
}
afterEach(() => t.close());

const doctor = () => t.clinician("dev-brandt");
const nurse = () => t.clinician("dev-moreau");

async function openVisit() {
  const { encounterId: id } = await checkIn(t, subject, { appointmentId: crypto.randomUUID(), reason: "Headache" });
  const params = { encounterId: id };
  const { revision } = await nurse().encounters.get({ params });
  const saved = await nurse().encounters.saveRooming({
    params,
    payload: {
      expectedRevision: revision,
      rooming: {
        chiefComplaint: "Headache",
        vitals: {},
        medicationReconciliation: [],
        allergyReview: { state: "no-known-allergies", items: [], added: [] },
      },
    },
  });
  await nurse().encounters.completeRooming({ params, payload: { expectedRevision: saved.revision } });
  await document({}, id);
  return id;
}

async function document(change: Partial<DocumentationInput>, id = encounterId) {
  const params = { encounterId: id };
  const { revision, documentation } = await doctor().encounters.get({ params });
  await doctor().encounters.saveDocumentation({
    params,
    payload: {
      expectedRevision: revision,
      documentation: {
        ...documentation,
        sections: documentation.sections.map((s) => ({ ...s, text: "Reviewed" })),
        diagnoses: [
          { code: HYPERTENSION, title: "Hypertension", primary: true, addToProblemList: false, labels: ["genetic"] },
        ],
        ...change,
      },
    },
  });
}

const draft = (change: Partial<LabOrderInput> = {}, by = doctor(), id = encounterId) =>
  by.labOrders.draft({
    params: { encounterId: id },
    payload: {
      submissionId: crypto.randomUUID(),
      title: "Potassium",
      code: { system: "http://loinc.org", code: "2823-3" },
      instructions: "Fasting",
      diagnoses: [HYPERTENSION],
      expectedBy: "2026-06-03",
      ...change,
    },
  });
const authorize = (orderId: string, by = doctor()) => by.labOrders.authorize({ params: { orderId } });
const send = (orderId: string, by = doctor()) => by.labOrders.send({ params: { orderId } });
const cancel = (orderId: string, by = doctor()) =>
  by.labOrders.cancel({ params: { orderId }, payload: { reason: "Not needed" } });
const issue = (orderId: string, by = doctor()) => by.labOrders.issueRequisition({ params: { orderId } });
const settle = async (orderId: string, change: Partial<LabOrderReconciliationInput> = {}, by = doctor()) => {
  const flaggedAt = (await outstanding()).find((o) => o.id === orderId)?.flag?.since ?? "2026-01-01T00:00:00.000Z";
  return by.labOrders.reconcile({
    params: { orderId },
    payload: { flaggedAt, outcome: "will-run", note: "Spoke to Lena's lab", ...change },
  });
};
const place = async () => (await authorize((await draft()).id)).id;
const outstanding = async () => (await doctor().labOrders.outstanding()).orders;
const visitOrders = async () => (await doctor().labOrders.listForVisit({ params: { encounterId } })).orders;

async function sign() {
  const params = { encounterId };
  const { revision } = await doctor().encounters.get({ params });
  const { problems, medications, allergies } = await doctor().encounters.clinicalSummary({ params: { subject } });
  return doctor().encounters.sign({
    params,
    payload: {
      expectedRevision: revision,
      reviewedVersions: [...problems, ...medications, ...allergies].map((r) => r.versionId),
    },
  });
}
async function cancelVisit() {
  const params = { encounterId };
  const { revision } = await doctor().encounters.get({ params });
  await doctor().encounters.cancel({ params, payload: { expectedRevision: revision, reason: "Left" } });
}

it("holds a result from another laboratory than the one the order was sent to", async () => {
  const orderId = await place();
  await send(orderId);
  const reports = t.clinician("dev-admin").reports;
  const { token } = await reports.addSource({ payload: { name: "Exchange", authors: ["Other Lab", LABORATORY] } });
  const deliver = (organization: string) =>
    t.clinician(token).reportIntake.deliver({
      payload: {
        reportId: "R-1",
        status: "final",
        orderId,
        author: { organization },
        patient: { mrn: "DEMO-7", displayName: "Lena Ordered", birthDate: "1980-04-02" },
        issuedAt: "2026-06-01T08:00:00.000Z",
        result: {
          title: "Potassium",
          code: { system: "http://loinc.org", code: "2823-3" },
          observations: [{ name: "Potassium", value: 4.1 }],
        },
      },
    });
  await deliver("Other Lab");
  expect((await doctor().reports.held()).reports.map((r) => r.reasons)).toEqual([["order-not-matched"]]);
  await deliver(LABORATORY);
  expect((await visitOrders()).map((o) => o.status)).toEqual(["resulted"]);
});

describe("placing", () => {
  it("lets a nurse draft and only a physician of the clinic authorize, send or cancel a placed order", async () => {
    const { id, status, labels } = await draft({}, nurse());
    expect({ status, labels }).toEqual({ status: "draft", labels: ["genetic"] });
    for (const token of ["dev-moreau", "dev-desk", "dev-admin"])
      await expect(authorize(id, t.clinician(token))).rejects.toMatchObject({ status: 403 });
    await expect(authorize(id, t.clinician("dev-okafor"))).rejects.toMatchObject({ status: 404 });
    const placed = await authorize(id);
    expect(placed).toMatchObject({ status: "placed", delivery: null, authorizedBy: { clinicianId: "clin-brandt" } });
    expect(await authorize(id)).toEqual(placed);
    for (const act of [send, cancel]) await expect(act(id, nurse())).rejects.toMatchObject({ status: 403 });
    for (const token of ["dev-desk", "dev-admin"])
      await expect(t.clinician(token).labOrders.outstanding()).rejects.toMatchObject({ status: 403 });
  });

  it("drafts a repeated request once and refuses another under the same id", async () => {
    const submissionId = crypto.randomUUID();
    const first = await draft({ submissionId });
    expect(await draft({ submissionId })).toEqual(first);
    for (const change of [{ title: "Sodium" }, { labels: ["hiv-sti" as const] }])
      await expect(draft({ submissionId, ...change })).rejects.toMatchObject({ status: 409 });
    expect(await visitOrders()).toHaveLength(1);
  });

  it("needs a diagnosis of the visit, a clinical owner and a return date to come", async () => {
    await expect(draft({ diagnoses: [{ system: ICD, code: "E11.9" }] })).rejects.toMatchObject({ status: 422 });
    await expect(draft({ ownerId: ClinicianId.make("clin-desk") })).rejects.toMatchObject({ status: 422 });
    await expect(draft({ ownerId: ClinicianId.make("clin-okafor") })).rejects.toMatchObject({ status: 422 });
    await expect(draft({ expectedBy: "2026-05-20" })).rejects.toMatchObject({ status: 422 });
    const { id } = await draft();
    await document({
      diagnoses: [{ code: { system: ICD, code: "R51" }, title: "Headache", primary: true, addToProblemList: false }],
    });
    await expect(authorize(id)).rejects.toMatchObject({ status: 409 });
  });
});

describe("signing", () => {
  it("refers to a placed order once, with its labels, and not to a cancelled one", async () => {
    const id = await place();
    await cancel(await place());
    const { published } = await sign();
    const orders = published.filter((r) => r.content.order);
    expect(orders.map((r) => [r.content.order?.id, r.header.body.labels])).toEqual([[id, ["genetic"]]]);
    expect(published[0]?.content.text?.match(/Potassium/g)).toHaveLength(1);
    await expect(sign()).rejects.toMatchObject({ status: 409 });
    expect((await visitOrders()).map((o) => [o.id === id, o.signed]).sort()).toEqual([
      [false, false],
      [true, true],
    ]);
  });

  it("waits until every draft is authorized or cancelled", async () => {
    const { id } = await draft();
    await expect(sign()).rejects.toMatchObject({ details: { missing: ["lab-order-draft"] } });
    await cancel(id, nurse());
    await sign();
    await expect(draft()).rejects.toMatchObject({ status: 409 });
  });

  it("is the only way to refer to a tracked order, and the reference cannot be rewritten", async () => {
    const id = await place();
    const order = { id, kind: "lab" as const, title: "Potassium", instructions: "Fasting" };
    const forged = await doctor().clinician.createDraft({
      params: { subject },
      payload: { clientDraftId: "forged", category: "care-plan", labels: [], content: { title: "Potassium", order } },
    });
    await expect(
      doctor().clinician.signOffDraft({
        params: { draftId: forged.id },
        payload: { expectedRevision: forged.revision },
      }),
    ).rejects.toMatchObject({ status: 422 });
    const signed = (await sign()).published.find((r) => r.content.order);
    if (!signed) throw new Error("the visit should refer to its order");
    const correct = (content: typeof signed.content) =>
      doctor().encounters.correctRecord({
        params: { recordId: signed.header.body.recordId },
        payload: { expectedVersionId: signed.header.body.versionId, content, labels: ["hiv-sti"], reason: "Label" },
      });
    await expect(correct({ ...signed.content, title: "Sodium" })).rejects.toMatchObject({ status: 409 });
    expect((await correct(signed.content)).header.body.labels).toEqual(["genetic", "hiv-sti"]);
    await send(id);
    expect(lab.orders()[0]?.order?.sensitivity).toEqual(["genetic", "hiv-sti"]);
  });

  it("keeps a corrected label when a failed send is repeated", async () => {
    const id = await place();
    lab.answer = "is unreachable";
    await send(id);
    const signed = (await sign()).published.find((r) => r.content.order);
    if (!signed) throw new Error("the visit should refer to its order");
    const { recordId, versionId } = signed.header.body;
    await doctor().encounters.correctRecord({
      params: { recordId },
      payload: { expectedVersionId: versionId, content: signed.content, labels: ["hiv-sti"], reason: "Label" },
    });
    lab.answer = "accepts";
    await send(id);
    expect((await visitOrders())[0]?.labels).toEqual(["genetic", "hiv-sti"]);
  });
});

describe("sending", () => {
  it("tells the laboratory the labels and patient details as of the first send", async () => {
    const id = await place();
    await document({ labels: ["mental-health"] });
    await send(id);
    expect(lab.orders()[0]?.order?.sensitivity).toEqual(["genetic", "mental-health"]);
    expect((await visitOrders())[0]?.labels).toEqual(["genetic", "mental-health"]);
  });

  it("retries until acknowledged and never becomes a second order at the laboratory", async () => {
    const id = await place();
    lab.answer = "is unreachable";
    expect(await send(id)).toMatchObject({
      status: "placed",
      delivery: { status: "failed", attempts: 1, error: "The laboratory is unreachable" },
    });
    lab.answer = "accepts, but its answer is lost";
    expect((await send(id)).delivery).toMatchObject({ status: "failed", attempts: 2 });
    // A demographic edit between attempts must not change the order the laboratory already has.
    const patient = (await doctor().clinician.listPatients()).patients.find((p) => p.subject === subject);
    await t.clinician("dev-desk").clinician.editPatient({
      params: { subject },
      payload: {
        displayName: "Lena Renamed",
        birthDate: "1980-04-02",
        mrn: "DEMO-7",
        expectedRevision: patient?.revision ?? 0,
      },
    });
    lab.answer = "accepts";
    expect((await send(id)).delivery).toMatchObject({ status: "acknowledged", attempts: 3, error: null });
    expect((await send(id)).delivery).toMatchObject({ status: "acknowledged", attempts: 3 });
    expect(lab.receipts).toHaveLength(2);
    expect(lab.receipts[1]).toEqual(lab.receipts[0]);
    expect(lab.orders()).toMatchObject([
      {
        timesReceived: 2,
        cancelled: false,
        order: { orderId: id, patient: { mrn: "DEMO-7" }, sensitivity: ["genetic"] },
      },
    ]);
  });

  it("records a broken connection as a failed send", async () => {
    const id = await place();
    Object.assign(lab, { place: () => Effect.die(new Error("socket detail")) });
    expect((await send(id)).delivery).toMatchObject({ status: "failed", error: "The laboratory connection failed." });
  });

  it("sends neither a draft nor anything without a connected laboratory", async () => {
    await expect(send((await draft()).id)).rejects.toMatchObject({ status: 409 });
    await t.close();
    await start({});
    await expect(send(await place())).rejects.toMatchObject({ status: 409 });
    expect(await outstanding()).toMatchObject([{ status: "placed", delivery: null }]);
    expect(lab.receipts).toEqual([]);
  });
});

describe("issuing a requisition", () => {
  it("gives the physician what Glanis knows about a placed order, as it stands now", async () => {
    const { id } = await draft();
    await expect(issue(id)).rejects.toMatchObject({ status: 409 });
    await authorize(id);
    await document({ labels: ["mental-health"] });
    await expect(issue(id, nurse())).rejects.toMatchObject({ status: 403 });
    expect(await issue(id)).toMatchObject({
      orderId: id,
      clinic: "Northside Hospital",
      laboratory: null,
      patient: { displayName: "Lena Ordered", birthDate: "1980-04-02", mrn: "DEMO-7" },
      test: { title: "Potassium", code: { code: "2823-3" } },
      instructions: "Fasting",
      diagnoses: [{ title: "Hypertension", code: HYPERTENSION }],
      labels: ["genetic", "mental-health"],
      authorizedBy: "Dr. Lucas Brandt",
      owner: "Dr. Lucas Brandt",
      expectedBy: "2026-06-03",
    });
    expect((await outstanding())[0]).toMatchObject({ delivery: null, requisitionIssuedAt: expect.any(String) });
    await cancelVisit();
    await expect(issue(id)).rejects.toMatchObject({ status: 409 });
  });

  it("keeps a cancelled order outstanding until someone settles the printed copy", async () => {
    const id = await place();
    await issue(id);
    expect(await cancel(id)).toMatchObject({ status: "cancelled", cancellation: null });
    expect(await outstanding()).toMatchObject([{ id, flag: { reason: "requisition-issued", reconciliation: null } }]);
    await settle(id, { outcome: "will-not-run" });
    expect(await outstanding()).toEqual([]);
  });

  it("asks again when a printed order is cancelled after its flag was settled", async () => {
    const id = await place();
    await issue(id);
    await cancelVisit();
    await settle(id, { outcome: "will-not-run" });
    expect(await cancel(id)).toMatchObject({ flag: { reason: "visit-cancelled", reconciliation: null } });
    expect(await outstanding()).toHaveLength(1);
  });
});

describe("settling a flagged order", () => {
  it("records a physician's decision once and leaves the order and its cancellation alone", async () => {
    const id = await place();
    await send(id);
    await expect(settle(id)).rejects.toMatchObject({ status: 409 });
    await cancelVisit();
    await expect(settle(id, {}, nurse())).rejects.toMatchObject({ status: 403 });
    await expect(settle(id, { flaggedAt: "2026-01-01T00:00:00.000Z" })).rejects.toMatchObject({ status: 409 });
    const settled = await settle(id);
    expect(settled).toMatchObject({
      status: "placed",
      cancellation: null,
      flag: {
        reason: "visit-cancelled",
        reconciliation: { by: { clinicianId: "clin-brandt" }, outcome: "will-run", note: "Spoke to Lena's lab" },
      },
    });
    expect(await settle(id)).toEqual(settled);
    await expect(settle(id, { outcome: "will-not-run" })).rejects.toMatchObject({ status: 409 });
    expect(await cancel(id)).toMatchObject({
      status: "cancelled",
      cancellation: { status: "pending" },
      flag: { reconciliation: { outcome: "will-run" } },
    });
    expect(lab.receipts.map((r) => r.kind)).toEqual(["order"]);
    const events = await t.node.runEffect(
      orgRead(OrganizationId.make("org-northside"), listAudit(OrganizationId.make("org-northside"))),
    );
    expect(events.filter((e) => e.type === "lab-order-reconciled")).toMatchObject([
      { actor: { id: "clin-brandt" }, details: { orderId: id, outcome: "will-run", note: "Spoke to Lena's lab" } },
    ]);
  });

  it("drops a settled draft from the outstanding orders", async () => {
    const { id } = await draft();
    await cancelVisit();
    await settle(id, { outcome: "not-received" });
    expect(await outstanding()).toEqual([]);
  });

  it("asks for a new decision once the visit proves to be another patient's, and keeps hiding the patient", async () => {
    const id = await place();
    const published = (await sign()).published;
    const note = published[0]?.header.body;
    const own = published.find((r) => r.content.order)?.header.body;
    if (!note || !own) throw new Error("the visit should have a note and refer to its order");
    const entered = (r: typeof note) =>
      doctor().encounters.retractRecord({
        params: { recordId: r.recordId },
        payload: { status: "entered-in-error", versionId: r.versionId, reason: "Mistake" },
      });
    await entered(own);
    await settle(id);
    await doctor().encounters.retractRecord({
      params: { recordId: note.recordId },
      payload: { status: "retracted-wrong-patient", reason: "Another patient's" },
    });
    expect(await outstanding()).toMatchObject([{ flag: { reason: "retracted-wrong-patient", reconciliation: null } }]);
    const settled = await settle(id);
    expect(settled).toMatchObject({ patient: null, flag: { reconciliation: { outcome: "will-run", note: null } } });
    await expect(issue(id)).rejects.toMatchObject({ status: 409 });
    await expect(send(id)).rejects.toMatchObject({ status: 409 });
    expect(JSON.stringify(await outstanding())).not.toMatch(/Lena|DEMO-7|Potassium|I10/);
  });
});

describe("cancelling an order", () => {
  it("stays pending until the laboratory acknowledges it, even after a failed send", async () => {
    const id = await place();
    lab.answer = "is unreachable";
    await send(id);
    expect(await cancel(id)).toMatchObject({ status: "cancelled", cancellation: { status: "pending", attempts: 0 } });
    expect(await send(id)).toMatchObject({
      status: "cancelled",
      delivery: { status: "failed" },
      cancellation: { status: "pending", attempts: 1, error: "The laboratory is unreachable" },
    });
    expect((await outstanding()).map((o) => o.id)).toEqual([id]);
    lab.answer = "accepts";
    expect((await send(id)).cancellation).toMatchObject({ status: "acknowledged" });
    expect(await outstanding()).toEqual([]);
    expect(lab.receipts.map((r) => r.kind)).toEqual(["cancellation"]);
  });

  it("needs nothing from the laboratory when the order was never sent", async () => {
    const id = await place();
    expect((await cancel(id)).cancellation).toBeNull();
    await expect(send(id)).rejects.toMatchObject({ status: 409 });
    expect(await outstanding()).toEqual([]);
  });
});

describe("a visit that is cancelled or retracted", () => {
  it("flags its orders, drafts included, and cancels none of them", async () => {
    const id = await place();
    await send(id);
    const unsent = await place();
    const { id: drafted } = await draft();
    await cancelVisit();
    const flagged = await outstanding();
    expect(new Map(flagged.map((o) => [o.id, [o.status, o.flag?.reason]]))).toEqual(
      new Map([
        [id, ["placed", "visit-cancelled"]],
        [unsent, ["placed", "visit-cancelled"]],
        [drafted, ["draft", "visit-cancelled"]],
      ]),
    );
    await expect(send(unsent)).rejects.toMatchObject({ status: 409 });
    await expect(authorize(drafted)).rejects.toMatchObject({ status: 409 });
    expect(lab.receipts).toHaveLength(1);
  });

  it("withholds the patient, visit and test of a misfiled order, and still lets it be cancelled at the laboratory", async () => {
    const settled = await place();
    await cancel(settled);
    const id = await place();
    lab.answer = "is unreachable";
    await send(id);
    const [note] = (await sign()).published;
    if (!note) throw new Error("the visit should have a note");
    const retract = (payload: Parameters<ReturnType<typeof doctor>["encounters"]["retractRecord"]>[0]["payload"]) =>
      doctor().encounters.retractRecord({ params: { recordId: note.header.body.recordId }, payload });
    await retract({ status: "entered-in-error", versionId: note.header.body.versionId, reason: "Mistake" });
    expect((await outstanding())[0]).toMatchObject({
      flag: { reason: "entered-in-error" },
      patient: { mrn: "DEMO-7" },
    });
    await retract({ status: "retracted-wrong-patient", reason: "Another patient's" });
    const [misfiled] = await outstanding();
    expect(misfiled).toMatchObject({
      id,
      status: "placed",
      flag: { reason: "retracted-wrong-patient" },
      patient: null,
      encounterId: null,
    });
    expect(JSON.stringify(misfiled)).not.toMatch(/Lena|DEMO-7|Potassium|I10/);
    await expect(visitOrders()).rejects.toMatchObject({ status: 404 });
    await expect(authorize(id)).rejects.toMatchObject({ status: 404 });
    expect(misfiled?.delivery).toMatchObject({ status: "failed", error: null });
    expect(await cancel(settled)).toMatchObject({ patient: null, encounterId: null });
    lab.answer = "accepts";
    await cancel(id);
    expect(await send(id)).toMatchObject({ patient: null, cancellation: { status: "acknowledged" } });
    // The laboratory's acknowledgement is not the physician's decision.
    expect((await outstanding()).map((o) => o.id)).toEqual([id]);
    await settle(id, { outcome: "will-not-run" });
    expect(await outstanding()).toEqual([]);
    const events = await t.node.runEffect(
      orgRead(OrganizationId.make("org-northside"), listAudit(OrganizationId.make("org-northside"))),
    );
    const ofOrder = events.filter((e) => [e.details.orderId, e.details.orderIds].flat().includes(id));
    expect(ofOrder.map((e) => e.type)).toEqual([
      "lab-order-placed",
      "lab-order-sent",
      "lab-order-answered",
      "lab-orders-flagged",
      "lab-orders-flagged",
      "lab-order-cancelled",
      "lab-order-sent",
      "lab-order-answered",
      "lab-order-reconciled",
    ]);
  });

  it("flags an order whose own signed record is retracted", async () => {
    const id = await place();
    const signed = (await sign()).published.find((r) => r.content.order)?.header.body;
    if (!signed) throw new Error("the visit should refer to its order");
    await doctor().encounters.retractRecord({
      params: { recordId: signed.recordId },
      payload: { status: "entered-in-error", versionId: signed.versionId, reason: "Wrong test" },
    });
    expect(await outstanding()).toMatchObject([{ id, status: "placed", flag: { reason: "entered-in-error" } }]);
  });
});
