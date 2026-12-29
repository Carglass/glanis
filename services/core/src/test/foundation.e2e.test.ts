import { ApiError } from "@glanis/api-contract";
import {
  type CategoryId,
  type ClinicianLabel,
  findChainBreak,
  matchesCheckpoint,
  type PublicKey,
  type Subject,
  type VersionId,
  verifyRecordVersion,
} from "@glanis/domain";
import type { PatientWallet } from "@glanis/patient-core";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { listAudit } from "../repos/audit";
import { orgRead } from "../services/context";
import { openMemoryWallet, signRecord, startTestNode, type TestNode } from "./testing";

/**
 * The Foundation demonstration, end to end over HTTP:
 * two organizations, a real patient wallet, real signatures and a real database.
 */
describe("Foundation demonstration", () => {
  let t: TestNode;
  let wallet: PatientWallet;
  const harbor = () => t.clinician("dev-okafor");
  const northside = () => t.clinician("dev-brandt");
  const ids: {
    harborSubject?: Subject;
    northsideSubject?: Subject;
    request?: string;
    grant?: string;
    versions: Record<string, VersionId>;
  } = { versions: {} };

  beforeAll(async () => {
    t = await startTestNode();
    wallet = await openMemoryWallet({ now: () => t.clock.now(), fetch: t.fetch });
  });
  afterAll(() => t.close());

  it("1. organization A captures and signs off records", async () => {
    const p = await harbor().clinician.registerPatient({
      payload: { displayName: "Maya Lindqvist", birthDate: "1988-04-12" },
    });
    ids.harborSubject = p.subject;
    const { code } = await harbor().clinician.issueLinkCode({ params: { subject: p.subject } });
    await wallet.link(t.url, code);

    const capture = async (category: CategoryId, title: string, labels: ClinicianLabel[] = []) => {
      const v = await signRecord(harbor().clinician, p.subject, {
        category,
        labels,
        content: { title },
      });
      ids.versions[category] = v.header.body.versionId;
      return v;
    };
    const allergy = await capture("allergies", "Penicillin — anaphylaxis");
    await capture("medications", "Sertraline 50 mg daily");
    await capture("conditions", "Generalized anxiety disorder", ["mental-health"]);
    await capture("encounters", "Follow-up visit note");
    const pregnancy = await capture("pregnancy", "Pregnant, 12 weeks");

    expect(allergy.header.body.labels).toEqual([]);
    // Pregnancy records are labeled automatically.
    expect(pregnancy.header.body.labels).toEqual(["sexual-reproductive-health"]);
  });

  it("2. the patient's app syncs and verifies them", async () => {
    await wallet.sync();
    const records = wallet.records();
    expect(records).toHaveLength(5);
    const harborKey = wallet.connections()[0]?.organizationKey;
    for (const r of records) expect(verifyRecordVersion(t.node.crypto, r.version, harborKey)).toBe(true);
  });

  it("3. organization B links and sees only the discovery manifest", async () => {
    const p = await northside().clinician.registerPatient({
      payload: { displayName: "Maya Lindqvist", birthDate: "1988-04-12" },
    });
    ids.northsideSubject = p.subject;
    // Pseudonymous per organization: nothing to correlate.
    expect(p.subject).not.toBe(ids.harborSubject);
    const { code } = await northside().clinician.issueLinkCode({ params: { subject: p.subject } });
    await wallet.link(t.url, code);

    const keys = wallet.connections().map((c) => c.publicKey);
    expect(new Set(keys).size).toBe(2);

    const chart = await northside().clinician.chart({ params: { subject: p.subject } });
    // Sensitive conditions, encounter notes and pregnancy are hidden by default.
    expect(chart.manifest?.categories).toEqual(["allergies", "medications"]);
    expect(chart.records).toEqual([]);
    expect(chart.received).toEqual([]);
  });

  it("4. organization B requests categories", async () => {
    const r = await northside().clinician.createAccessRequest({
      params: { subject: ids.northsideSubject as Subject },
      payload: {
        categories: ["allergies", "medications"],
        sensitivityScopes: [],
        purpose: { code: "medication-review", text: "Pre-operative medication review" },
        requestedDurationDays: 30,
      },
    });
    expect(r.status).toBe("pending");
    ids.request = r.id;
  });

  it("5. the patient approves, warned about what stays withheld", async () => {
    await wallet.sync();
    const [request] = wallet.pendingRequests();
    expect(request?.request.body.requester.displayName).toBe("Dr. Lucas Brandt");
    const choices = wallet.defaultChoices(ids.request as string);
    const org = request?.request.body.organizationId as string;
    expect(wallet.approvalWarnings(org, choices)).toEqual([
      { kind: "category-not-shared", category: "pregnancy", because: "medications" },
    ]);
    ids.grant = await wallet.approve(ids.request as string, choices);
    expect(wallet.grants()[0]?.status).toBe("active");
  });

  it("6. the app delivers, and a clinician at B reads them", async () => {
    const chart = await northside().clinician.chart({ params: { subject: ids.northsideSubject as Subject } });
    expect(chart.grants[0]).toMatchObject({ status: "active", deliveredCount: 2 });
    expect(chart.requests[0]?.status).toBe("granted");
    expect(chart.received.map((r) => r.category).sort()).toEqual(["allergies", "medications"]);
    // Listing shows metadata only: no clinical content.
    expect(JSON.stringify(chart.received)).not.toContain("Penicillin");
    const summary = await northside().encounters.clinicalSummary({
      params: { subject: ids.northsideSubject as Subject },
    });
    // A visit's overview warns that this clinic's allergy list is not the whole story.
    expect(summary.sharedAllergies).toBe(true);

    const opened = await northside().clinician.openReceived({
      params: { versionId: ids.versions.allergies as VersionId },
    });
    expect(opened.version.content.title).toBe("Penicillin — anaphylaxis");
    expect(opened.sourceOrganization.name).toBe("Harbor Family Clinic");

    // The other organization cannot read B's received copy.
    await expect(
      harbor().clinician.openReceived({ params: { versionId: ids.versions.allergies as VersionId } }),
    ).rejects.toThrow(ApiError);
  });

  it("7. the patient revokes: accessed records are sealed, the rest deleted", async () => {
    const result = await wallet.revoke(ids.grant as string);
    expect(result).toEqual({ applied: true, sealed: [ids.versions.allergies], deleted: [ids.versions.medications] });

    const chart = await northside().clinician.chart({ params: { subject: ids.northsideSubject as Subject } });
    expect(chart.received).toEqual([]);
    expect(chart.grants[0]?.status).toBe("revoked");
    const summary = await northside().encounters.clinicalSummary({
      params: { subject: ids.northsideSubject as Subject },
    });
    expect(summary.sharedAllergies).toBe(false);
    await expect(
      northside().clinician.openReceived({ params: { versionId: ids.versions.allergies as VersionId } }),
    ).rejects.toMatchObject({ status: 404 });

    await wallet.sync();
    expect(wallet.grants()[0]?.status).toBe("revoked");
    const northsideId = wallet.connections()[1]?.organizationId as string;
    expect(wallet.snapshot.holdings[northsideId]).toMatchObject({
      [ids.versions.allergies as string]: "sealed",
      [ids.versions.medications as string]: "deleted",
    });
  });

  it("the patient sees every access, and holds checkpoints that match the audit log", async () => {
    const conn = wallet.connections()[1];
    const types = wallet.activity(conn?.organizationId).map((e) => e.type);
    for (const t of [
      "patient-linked",
      "request-created",
      "grant-applied",
      "records-delivered",
      "record-accessed",
      "grant-revoked",
      "record-sealed",
      "record-deleted",
    ]) {
      expect(types).toContain(t);
    }
    expect(types).not.toContain("feed-pulled");

    const orgId = conn?.organizationId as string;
    const log = await t.node.runEffect(orgRead(orgId, listAudit(orgId)));
    expect(findChainBreak(t.node.crypto, log)).toBe(-1);
    const checkpoints = wallet.checkpoints(orgId);
    expect(checkpoints.length).toBeGreaterThan(0);
    for (const cp of checkpoints)
      expect(matchesCheckpoint(t.node.crypto, log, cp, conn?.organizationKey as PublicKey)).toBe(true);
    // Per-organization logs: none of Harbor's events are in Northside's chain.
    expect(log.every((e) => e.organizationId === conn?.organizationId)).toBe(true);
  });
});
