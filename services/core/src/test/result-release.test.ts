import type { FeedEntry } from "@glanis/api-contract";
import { OrganizationId, type RecordId, type Subject } from "@glanis/domain";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAudit } from "../repos/audit";
import { readFeed } from "../repos/feed";
import { orgRead } from "../services/context";
import { openMemoryWallet, startTestNode, type TestNode } from "./testing";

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

const releasePolicy = (resultRelease: "immediate" | "clinician-review", resultHoldDays = 2) =>
  admin().terminology.putClinicalSettings({
    payload: { terminologyRegion: "eu", unitSystem: "metric", resultRelease, resultHoldDays },
  });

/** A patient whose app is linked and synced. */
async function linkedPatient() {
  const { subject } = await desk().clinician.registerPatient({
    payload: { displayName: "Lena Held", birthDate: "1980-04-02" },
  });
  const wallet = await openMemoryWallet({ now: () => t.clock.now(), fetch: t.fetch });
  await wallet.link(t.url, (await physician().clinician.issueLinkCode({ params: { subject } })).code);
  await wallet.sync();
  return { subject: subject as Subject, wallet };
}

const sign = async (subject: Subject, category: string, title: string) => {
  const c = physician().clinician;
  const d = await c.createDraft({
    params: { subject },
    payload: { clientDraftId: globalThis.crypto.randomUUID(), category, labels: [], content: { title } } as never,
  });
  const v = await c.signOffDraft({ params: { draftId: d.id }, payload: { expectedRevision: d.revision } });
  return {
    recordId: v.header.body.recordId as RecordId,
    versionId: v.header.body.versionId,
    at: v.header.body.signedOffAt,
  };
};

const titlesIn = (wallet: Awaited<ReturnType<typeof openMemoryWallet>>) =>
  wallet
    .records()
    .map((r) => r.version.content.title)
    .sort();

const fedVersions = async (subject: string) =>
  (await t.node.runEffect(orgRead(ORG, readFeed(ORG, subject, 0)))).flatMap((f: FeedEntry) =>
    f.kind === "record-version" ? [f.payload.header.body.versionId as string] : [],
  );

describe("result release policy", () => {
  it("holds a new result for review and releases it when the hold ends, even to a device polling with an etag", async () => {
    await releasePolicy("clinician-review", 2);
    const { subject, wallet } = await linkedPatient();
    const result = await sign(subject, "results", "Lipid panel");
    await sign(subject, "conditions", "Asthma");

    // Other categories go out at once; the result waits, and the chart says until when.
    await wallet.sync();
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual(["Asthma"]);
    expect(await fedVersions(subject)).not.toContain(result.versionId);
    const releaseAt = new Date(Date.parse(result.at) + 2 * DAY).toISOString();
    const chart = await physician().clinician.chart({ params: { subject } });
    expect(chart.resultHolds).toEqual([{ recordId: result.recordId, versionId: result.versionId, releaseAt }]);
    const summary = await nurse().encounters.clinicalSummary({ params: { subject } });
    expect(summary.recentResults[0]).toMatchObject({ title: "Lipid panel", releaseAt });

    // A policy change applies to later results only.
    await releasePolicy("immediate");
    await sign(subject, "imaging", "Chest X-ray report");
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual(["Asthma", "Chest X-ray report"]);

    t.clock.advance(2 * DAY);
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual(["Asthma", "Chest X-ray report", "Lipid panel"]);
    const audit = await t.node.runEffect(orgRead(ORG, listAudit(ORG)));
    expect(audit.find((e) => e.type === "result-released")).toMatchObject({
      actor: { kind: "system", id: "result-release" },
      details: { recordId: result.recordId, versionId: result.versionId },
    });
    expect((await physician().clinician.chart({ params: { subject } })).resultHolds).toEqual([]);
  });

  it("lets a physician release a held result early, with any correction signed while it was held", async () => {
    await releasePolicy("clinician-review", 7);
    const { subject, wallet } = await linkedPatient();
    const result = await sign(subject, "results", "HbA1c");
    const corrected = await physician().encounters.correctRecord({
      params: { recordId: result.recordId },
      payload: {
        expectedVersionId: result.versionId,
        content: { title: "HbA1c (repeat)" },
        labels: [],
        reason: "Typo",
      },
    });
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual([]);

    await expect(nurse().encounters.releaseResult({ params: { recordId: result.recordId } })).rejects.toMatchObject({
      status: 403,
    });
    const released = await physician().encounters.releaseResult({ params: { recordId: result.recordId } });
    expect(released.released).toEqual([result.versionId, corrected.header.body.versionId]);
    await wallet.sync();
    // The wallet lists current versions; both versions were fed in chain order.
    expect(titlesIn(wallet)).toEqual(["HbA1c (repeat)"]);
    expect(await fedVersions(subject)).toEqual([result.versionId, corrected.header.body.versionId]);
    await expect(physician().encounters.releaseResult({ params: { recordId: result.recordId } })).rejects.toMatchObject(
      {
        status: 404,
      },
    );

    // A correction to a result the patient already has is not held again.
    await physician().encounters.correctRecord({
      params: { recordId: result.recordId },
      payload: {
        expectedVersionId: corrected.header.body.versionId,
        content: { title: "HbA1c (final)" },
        labels: [],
        reason: "Final",
      },
    });
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual(["HbA1c (final)"]);
  });

  it("never releases a held result retracted before its release", async () => {
    await releasePolicy("clinician-review", 1);
    const { subject, wallet } = await linkedPatient();
    const result = await sign(subject, "results", "Potassium");
    await physician().encounters.retractRecord({
      params: { recordId: result.recordId },
      payload: { status: "entered-in-error", versionId: result.versionId, reason: "Wrong sample" },
    });
    expect((await physician().clinician.chart({ params: { subject } })).resultHolds).toEqual([]);
    t.clock.advance(2 * DAY);
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual([]);
    expect(await fedVersions(subject)).not.toContain(result.versionId);
  });

  it("sends results on sign-off under the default immediate policy", async () => {
    const { subject, wallet } = await linkedPatient();
    await sign(subject, "results", "Ferritin");
    await wallet.sync();
    expect(titlesIn(wallet)).toEqual(["Ferritin"]);
    expect((await physician().clinician.chart({ params: { subject } })).resultHolds).toEqual([]);
  });
});
