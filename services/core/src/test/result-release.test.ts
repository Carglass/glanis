import { expandSmartText, type ResultHoldTarget } from "@glanis/api-contract";
import { type CategoryId, OrganizationId, type RecordId, type Subject, type VersionId } from "@glanis/domain";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { listAudit } from "../repos/audit";
import { readFeed } from "../repos/feed";
import { orgRead } from "../services/context";
import { checkIn, openMemoryWallet, signRecord, startTestNode, type TestNode } from "./testing";

const ORG = OrganizationId.make("org-northside");
const DAY = 86_400_000;

let t: TestNode;
beforeEach(async () => {
  t = await startTestNode();
});
afterEach(() => t.close());

const physician = () => t.clinician("dev-brandt");
const nurse = () => t.clinician("dev-moreau");
const admin = () => t.clinician("dev-admin");
const desk = () => t.clinician("dev-desk");

const imagingPolicy = (imagingRelease: "immediate" | "clinician-review", imagingHoldDays = 2) =>
  admin().terminology.putClinicalSettings({
    payload: {
      terminologyRegion: "eu",
      unitSystem: "metric",
      imagingRelease,
      imagingHoldDays,
      criticalReviewMinutes: 60,
    },
  });

/** A patient whose app is linked and synced. */
async function linkedPatient(displayName = "Lena Held") {
  const { subject } = await desk().clinician.registerPatient({
    payload: { displayName, birthDate: "1980-04-02" },
  });
  const wallet = await openMemoryWallet({ now: () => t.clock.now(), fetch: t.fetch });
  await wallet.link(t.url, (await physician().clinician.issueLinkCode({ params: { subject } })).code);
  await wallet.sync();
  return { subject, wallet };
}

const sign = async (subject: Subject, category: CategoryId, title: string) => {
  const v = await signRecord(physician().clinician, subject, { category, content: { title } });
  return {
    recordId: v.header.body.recordId,
    versionId: v.header.body.versionId,
    at: v.header.body.signedOffAt,
  };
};

const correct = (recordId: RecordId, expectedVersionId: VersionId, title: string) =>
  physician().encounters.correctRecord({
    params: { recordId },
    payload: { expectedVersionId, content: { title }, labels: [], reason: "Correction" },
  });

const titlesIn = (wallet: Awaited<ReturnType<typeof openMemoryWallet>>) =>
  wallet
    .records()
    .map((r) => r.version.content.title)
    .sort();

const fedVersions = async (subject: string) =>
  (await t.node.runEffect(orgRead(ORG, readFeed(ORG, subject, 0)))).flatMap((f) =>
    f.kind === "record-version" ? [f.payload.header.body.versionId] : [],
  );

describe("the imaging release policy", () => {
  it("holds a new report for review and releases it when the hold ends, even to a device polling with an etag", async () => {
    await imagingPolicy("clinician-review", 2);
    const { subject, wallet } = await linkedPatient();
    const result = await sign(subject, "imaging", "Lipid panel");
    await sign(subject, "conditions", "Asthma");

    // Other categories go out at once; the result waits, and the chart says until when.
    await wallet.sync();
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual(["Asthma"]);
    expect(await fedVersions(subject)).not.toContain(result.versionId);
    const releaseAt = new Date(Date.parse(result.at) + 2 * DAY).toISOString();
    const chart = await physician().clinician.chart({ params: { subject } });
    expect(chart.unreleased).toEqual([{ recordId: result.recordId, versionId: result.versionId, releaseAt }]);
    const summary = await nurse().encounters.clinicalSummary({ params: { subject } });
    expect(summary.recentResults[0]).toMatchObject({ title: "Lipid panel", releaseAt });

    // Laboratory results do not follow it.
    await sign(subject, "results", "Ferritin");
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual(["Asthma", "Ferritin"]);

    t.clock.advance(2 * DAY);
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual(["Asthma", "Ferritin", "Lipid panel"]);
    const audit = await t.node.runEffect(orgRead(ORG, listAudit(ORG)));
    expect(audit.find((e) => e.type === "result-released")).toMatchObject({
      actor: { kind: "system", id: "result-release" },
      details: { recordId: result.recordId, versionId: result.versionId },
    });
    expect((await physician().clinician.chart({ params: { subject } })).unreleased).toEqual([]);
  });

  it("lets a physician release a held report early, with any correction signed while it was held", async () => {
    await imagingPolicy("clinician-review", 7);
    const { subject, wallet } = await linkedPatient();
    const result = await sign(subject, "imaging", "HbA1c");
    const corrected = await correct(result.recordId, result.versionId, "HbA1c (repeat)");
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual([]);

    const release = (expectedVersionId: VersionId, who = physician()) =>
      who.encounters.releaseResult({ params: { recordId: result.recordId }, payload: { expectedVersionId } });
    await expect(release(corrected.header.body.versionId, nurse())).rejects.toMatchObject({ status: 403 });
    // The physician reviewed the original; the correction signed since then must not go out unseen.
    await expect(release(result.versionId)).rejects.toMatchObject({ status: 409 });
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual([]);
    const released = await release(corrected.header.body.versionId);
    expect(released.released).toEqual([result.versionId, corrected.header.body.versionId]);
    await wallet.sync();
    // The wallet lists current versions; both versions were fed in chain order.
    expect(titlesIn(wallet)).toEqual(["HbA1c (repeat)"]);
    expect(await fedVersions(subject)).toEqual([result.versionId, corrected.header.body.versionId]);
    await expect(release(corrected.header.body.versionId)).rejects.toMatchObject({ status: 404 });

    // A correction to a result the patient already has is not held again.
    await correct(result.recordId, corrected.header.body.versionId, "HbA1c (final)");
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual(["HbA1c (final)"]);
  });

  it("keeps a held report out of smart text, since a visit note reaches the patient at once", async () => {
    await imagingPolicy("clinician-review", 2);
    const { subject, wallet } = await linkedPatient();
    await sign(subject, "imaging", "Lipid panel");
    const summary = await nurse().encounters.clinicalSummary({ params: { subject } });
    expect(summary.recentResults.map((r) => r.title)).toEqual(["Lipid panel"]);
    expect(summary.smartVersions?.[".results"]).toEqual([]);
    expect(expandSmartText(".results", { summary })).toBe("No recent results.");

    // Template text expanded by the node at rooming leaves it out too.
    await admin().encounters.putTemplate({
      params: { templateId: "fu" },
      payload: {
        name: "Follow-up",
        visitType: "follow-up",
        sections: [{ key: "plan", title: "Plan", required: false, defaultText: ".results" }],
        phrases: [],
      },
    });
    const { encounterId } = await checkIn(t, subject, {
      appointmentId: null,
      visitType: "follow-up",
      reason: "Results",
    });
    const e = await nurse().encounters.get({ params: { encounterId } });
    const roomed = await nurse().encounters.completeRooming({
      params: { encounterId },
      payload: { expectedRevision: e.revision },
    });
    expect(roomed.documentation.sections.find((s) => s.key === "plan")?.text).toBe("No recent results.");

    // Past its release time it stays out until the patient's sync actually releases it, so a retraction
    // in between can still keep it from the patient.
    t.clock.advance(2 * DAY);
    const due = await nurse().encounters.clinicalSummary({ params: { subject } });
    expect(due.smartVersions?.[".results"]).toEqual([]);
    expect(due.recentResults[0]?.releaseAt).toBeDefined();
    expect((await physician().clinician.chart({ params: { subject } })).unreleased).toHaveLength(1);
    await wallet.sync();
    const released = await nurse().encounters.clinicalSummary({ params: { subject } });
    expect(released.smartVersions?.[".results"]).toHaveLength(1);
    expect(expandSmartText(".results", { summary: released })).toContain("Lipid panel");
  });

  it("opens a chart with the summary the endpoint gives, in one audited view", async () => {
    await imagingPolicy("clinician-review", 2);
    const { subject } = await linkedPatient();
    await sign(subject, "conditions", "Asthma");
    const mistaken = await sign(subject, "medications", "Salbutamol");
    const misfiled = await sign(subject, "allergies", "Latex");
    const result = await sign(subject, "imaging", "Lipid panel");
    await physician().encounters.retractRecord({
      params: { recordId: mistaken.recordId },
      payload: { status: "entered-in-error", versionId: mistaken.versionId, reason: "Never taken" },
    });
    t.clock.advance(1000);
    await physician().encounters.retractRecord({
      params: { recordId: misfiled.recordId },
      payload: { status: "retracted-wrong-patient", reason: "Other patient" },
    });
    const views = async () =>
      (await t.node.runEffect(orgRead(ORG, listAudit(ORG)))).filter((e) => e.type === "chart-viewed");

    const chart = await nurse().clinician.chart({ params: { subject } });
    const [view, ...others] = await views();
    expect(others).toEqual([]);
    expect(view?.details).toEqual({ versionIds: chart.records.map((r) => r.header.body.versionId) });
    // The chart leaves the misfiled record out; its summary still lists the retraction.
    expect(chart.records.map((r) => r.header.body.recordId)).not.toContain(misfiled.recordId);
    expect(chart.summary.retractions.map((r) => r.recordId)).toEqual([mistaken.recordId, misfiled.recordId]);
    expect(chart.summary.problems.map((r) => r.title)).toEqual(["Asthma"]);
    expect(chart.summary.medications).toEqual([]);
    expect(chart.summary.allergies).toEqual([]);
    expect(chart.summary.recentResults).toMatchObject([
      { versionId: result.versionId, releaseAt: chart.unreleased[0]?.releaseAt },
    ]);
    expect(chart.summary.smartVersions?.[".results"]).toEqual([]);
    expect({ ...chart.summary, sharedAllergies: false }).toEqual(
      await nurse().encounters.clinicalSummary({ params: { subject } }),
    );
  });

  it("withdraws a held chain when its newest version is entered in error, and holds a later correction", async () => {
    await imagingPolicy("clinician-review", 3);
    const { subject, wallet } = await linkedPatient();
    const v1 = await sign(subject, "imaging", "Sodium");
    const v2 = await correct(v1.recordId, v1.versionId, "Sodium (corrected)");
    await physician().encounters.retractRecord({
      params: { recordId: v1.recordId },
      payload: { status: "entered-in-error", versionId: v2.header.body.versionId, reason: "Wrong correction" },
    });
    // The chart has no current result, so the original must not reach the patient as current either.
    expect((await physician().clinician.chart({ params: { subject } })).unreleased).toEqual([]);
    t.clock.advance(4 * DAY);
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual([]);

    // The patient never had this result, so a new correction waits for review like a new result.
    const v3 = await correct(v1.recordId, v2.header.body.versionId, "Sodium (final)");
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual([]);
    expect((await physician().clinician.chart({ params: { subject } })).unreleased).toEqual([
      {
        recordId: v1.recordId,
        versionId: v3.header.body.versionId,
        releaseAt: new Date(Date.parse(v3.header.body.signedOffAt) + 3 * DAY).toISOString(),
      },
    ]);
    await physician().encounters.releaseResult({
      params: { recordId: v1.recordId },
      payload: { expectedVersionId: v3.header.body.versionId },
    });
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual(["Sodium (final)"]);
    expect(await fedVersions(subject)).toEqual([v3.header.body.versionId]);
  });

  it("keeps the current version held when an older held version is entered in error", async () => {
    await imagingPolicy("clinician-review", 3);
    const { subject, wallet } = await linkedPatient();
    const v1 = await sign(subject, "imaging", "Calcium");
    const v2 = await correct(v1.recordId, v1.versionId, "Calcium (corrected)");
    await physician().encounters.retractRecord({
      params: { recordId: v1.recordId },
      payload: { status: "entered-in-error", versionId: v1.versionId, reason: "Wrong sample" },
    });
    expect((await physician().clinician.chart({ params: { subject } })).unreleased).toMatchObject([
      { versionId: v2.header.body.versionId },
    ]);
    await physician().encounters.releaseResult({
      params: { recordId: v1.recordId },
      payload: { expectedVersionId: v2.header.body.versionId },
    });
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual(["Calcium (corrected)"]);
  });

  it("never releases a held report retracted before its release", async () => {
    await imagingPolicy("clinician-review", 1);
    const { subject, wallet } = await linkedPatient();
    const result = await sign(subject, "imaging", "Potassium");
    await physician().encounters.retractRecord({
      params: { recordId: result.recordId },
      payload: { status: "entered-in-error", versionId: result.versionId, reason: "Wrong sample" },
    });
    expect((await physician().clinician.chart({ params: { subject } })).unreleased).toEqual([]);
    t.clock.advance(2 * DAY);
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual([]);
    expect(await fedVersions(subject)).not.toContain(result.versionId);
  });

  it("sends results and reports on sign-off by default", async () => {
    const { subject, wallet } = await linkedPatient();
    await sign(subject, "results", "Ferritin");
    await sign(subject, "imaging", "Chest X-ray report");
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual(["Chest X-ray report", "Ferritin"]);
    expect((await physician().clinician.chart({ params: { subject } })).unreleased).toEqual([]);
  });
});

describe("a hold on laboratory results", () => {
  const hold = (subject: Subject, target: ResultHoldTarget, who = physician()) =>
    who.encounters.holdResults({ params: { subject }, payload: { target, reason: "Will tell them in person" } });
  const lift = (id: string, who = physician()) => who.encounters.liftResultHold({ params: { id } });

  it("keeps every new result of one patient back until a physician lifts it, with its reason on record", async () => {
    const { subject, wallet } = await linkedPatient();
    const other = await linkedPatient("Otto Other");
    const before = await sign(subject, "results", "Sodium");
    const set = await hold(subject, { kind: "patient" });
    const first = await sign(subject, "results", "Lipid panel");
    await sign(subject, "imaging", "Chest X-ray report");
    await sign(subject, "conditions", "Asthma");
    await sign(other.subject, "results", "Calcium");
    // The patient already has this one, so they keep following it.
    await correct(before.recordId, before.versionId, "Sodium (corrected)");
    t.clock.advance(365 * DAY);
    await wallet.sync();
    await other.wallet.sync();
    expect(titlesIn(wallet)).toEqual(["Asthma", "Chest X-ray report", "Sodium (corrected)"]);
    expect(titlesIn(other.wallet)).toEqual(["Calcium"]);

    const chart = await nurse().clinician.chart({ params: { subject } });
    expect(chart.resultHolds).toEqual([set]);
    expect(set).toMatchObject({ reason: "Will tell them in person", setBy: { clinicianId: "clin-brandt" } });
    expect(chart.unreleased).toEqual([{ recordId: first.recordId, versionId: first.versionId, releaseAt: null }]);
    expect(expandSmartText(".results", { summary: chart.summary })).not.toContain("Lipid panel");
    const bypass = { params: { recordId: first.recordId }, payload: { expectedVersionId: first.versionId } };
    await expect(physician().encounters.releaseResult(bypass)).rejects.toMatchObject({ status: 409 });

    expect(await lift(set.id)).toEqual({ released: [first.versionId] });
    await expect(lift(set.id)).rejects.toMatchObject({ status: 409 });
    await wallet.sync();
    expect(titlesIn(wallet)).toContain("Lipid panel");
    const audit = await t.node.runEffect(orgRead(ORG, listAudit(ORG)));
    expect(audit.filter((e) => e.type.startsWith("result-")).map((e) => [e.type, e.actor.id, e.details])).toEqual([
      ["result-hold-set", "clin-brandt", { holdId: set.id, kind: "patient", reason: "Will tell them in person" }],
      ["result-hold-lifted", "clin-brandt", { holdId: set.id, kind: "patient" }],
      ["result-released", "clin-brandt", { recordId: first.recordId, versionId: first.versionId }],
    ]);
    // The app learns of the release, not of the hold or why it was set.
    const told = wallet.activity().map((e) => e.type);
    expect(told).toContain("result-released");
    expect(told.filter((type) => type.startsWith("result-hold"))).toEqual([]);
  });

  it("on one result keeps back its later versions only, and outlasts a hold on the patient", async () => {
    const { subject, wallet } = await linkedPatient();
    const v1 = await sign(subject, "results", "HbA1c");
    const onResult = await hold(subject, { kind: "result", recordId: v1.recordId });
    const onPatient = await hold(subject, { kind: "patient" });
    await expect(hold(subject, { kind: "patient" })).rejects.toMatchObject({ status: 409 });
    const v2 = await correct(v1.recordId, v1.versionId, "HbA1c (repeat)");
    expect(await lift(onPatient.id)).toEqual({ released: [] });
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual(["HbA1c"]);
    expect(await lift(onResult.id)).toEqual({ released: [v2.header.body.versionId] });
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual(["HbA1c (repeat)"]);
  });

  it("is a physician's decision about their own clinic's patient, for a stated reason", async () => {
    const { subject } = await linkedPatient();
    const other = await linkedPatient("Otto Other");
    const theirs = await sign(other.subject, "results", "Calcium");
    const asthma = await sign(subject, "conditions", "Asthma");
    for (const staff of [nurse(), desk(), admin()])
      await expect(hold(subject, { kind: "patient" }, staff)).rejects.toMatchObject({ status: 403 });
    await expect(hold(subject, { kind: "patient" }, t.clinician("dev-okafor"))).rejects.toMatchObject({ status: 404 });
    for (const { recordId } of [theirs, asthma])
      await expect(hold(subject, { kind: "result", recordId })).rejects.toMatchObject({ status: 404 });
    await expect(hold(subject, { kind: "order", orderId: "no-such-order" })).rejects.toMatchObject({ status: 404 });
    await expect(
      physician().encounters.holdResults({
        params: { subject },
        payload: { target: { kind: "patient" }, reason: " " },
      }),
    ).rejects.toThrow();
    const { id } = await hold(subject, { kind: "patient" });
    await expect(lift(id, nurse())).rejects.toMatchObject({ status: 403 });
    await expect(lift(id, t.clinician("dev-okafor"))).rejects.toMatchObject({ status: 404 });
  });
});
