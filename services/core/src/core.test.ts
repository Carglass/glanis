import { ApiError, createClient } from "@glanis/api-contract";
import { type DeliveryBundle, sign } from "@glanis/domain";
import { MemoryStorage, PatientWallet } from "@glanis/patient-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DAY_MS } from "./clock";
import { listAudit } from "./repos/audit";
import { startTestNode, type TestNode } from "./testing";

let t: TestNode;
beforeEach(async () => {
  t = await startTestNode();
});
afterEach(() => t.close());

const harbor = () => t.clinician("dev-okafor");
const northside = () => t.clinician("dev-brandt");
const nurse = () => t.clinician("dev-moreau");

/** A patient linked to both organizations, with records at Harbor and an active Northside grant on allergies. */
async function sharedPatient(opts: { requesterOnly?: boolean; durationDays?: number } = {}) {
  const wallet = await PatientWallet.open(new MemoryStorage(), { now: () => t.clock.now() });
  const a = await harbor().call("registerPatient", { body: { displayName: "Sam Ortiz", birthDate: "1975-02-01" } });
  await wallet.link(t.url, (await harbor().call("issueLinkCode", { params: { subject: a.subject } })).code);
  const versions: Record<string, string> = {};
  for (const [category, title] of [
    ["allergies", "Latex allergy"],
    ["allergies", "Peanut allergy"],
    ["medications", "Metformin"],
  ] as const) {
    const d = await harbor().call("createDraft", {
      params: { subject: a.subject },
      body: { category, labels: [], content: { title } },
    });
    versions[title] = (await harbor().call("signOffDraft", { params: { draftId: d.id } })).header.body.versionId;
  }
  const b = await northside().call("registerPatient", { body: { displayName: "Sam Ortiz", birthDate: "1975-02-01" } });
  await wallet.link(t.url, (await northside().call("issueLinkCode", { params: { subject: b.subject } })).code);
  const r = await northside().call("createAccessRequest", {
    params: { subject: b.subject },
    body: {
      categories: ["allergies"],
      purpose: { code: "continuity-of-care", text: "Admission" },
      requestedDurationDays: 30,
    },
  });
  await wallet.sync();
  const grantId = await wallet.approve(r.id, {
    categories: ["allergies"],
    includeSensitive: [],
    durationDays: opts.durationDays ?? 30,
    requesterOnly: opts.requesterOnly,
  });
  const northsideConn = wallet.connections().find((c) => c.organizationId === "org-northside");
  const device = createClient({ baseUrl: t.url, token: northsideConn?.deviceToken });
  return { wallet, a, b, versions, grantId, device };
}

describe("consent boundary (ADR-0003 §1)", () => {
  it("keeps each organization's patients and records to itself", async () => {
    const { a } = await sharedPatient();
    await expect(northside().call("chart", { params: { subject: a.subject } })).rejects.toMatchObject({ status: 404 });
    const harborChart = await harbor().call("chart", { params: { subject: a.subject } });
    expect(harborChart.records).toHaveLength(3);
  });

  it("requires a link before any request", async () => {
    const p = await northside().call("registerPatient", { body: { displayName: "New", birthDate: "2000-01-01" } });
    await expect(
      northside().call("createAccessRequest", {
        params: { subject: p.subject },
        body: { categories: ["allergies"], purpose: { code: "other", text: "x" }, requestedDurationDays: 1 },
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("rejects unauthenticated calls", async () => {
    await expect(createClient({ baseUrl: t.url }).call("listPatients")).rejects.toMatchObject({ status: 401 });
    await expect(createClient({ baseUrl: t.url, token: "nope" }).call("feed")).rejects.toMatchObject({ status: 401 });
  });
});

describe("ingest re-checks everything (ADR-0003 §6)", () => {
  it("rejects records outside the grant even when the app sends them", async () => {
    const { wallet, grantId, device, versions } = await sharedPatient();
    const med = wallet.records().find((r) => r.version.header.body.versionId === versions.Metformin);
    const allergyBundle = wallet.snapshot.bindings["org-harbor→org-northside"];
    const harborConn = wallet.connections().find((c) => c.organizationId === "org-harbor");
    const bundle: DeliveryBundle = {
      version: med?.version as never,
      sourceLink: harborConn?.linkStatement as never,
      binding: allergyBundle as never,
      labelAssertions: [],
      restrictions: [],
    };
    const res = await device.call("deliver", { body: { grantId, bundles: [bundle] } });
    expect(res.accepted).toEqual([]);
    expect(res.rejected[0]?.reasons).toEqual(["category-not-granted"]);
  });

  it("rejects tampered content", async () => {
    const { wallet, grantId, device, versions } = await sharedPatient();
    const latex = wallet.records().find((r) => r.version.header.body.versionId === versions["Latex allergy"]);
    const harborConn = wallet.connections().find((c) => c.organizationId === "org-harbor");
    const bundle = {
      version: { ...latex?.version, content: { title: "No known allergies" } },
      sourceLink: harborConn?.linkStatement,
      binding: wallet.snapshot.bindings["org-harbor→org-northside"],
      labelAssertions: [],
      restrictions: [],
    } as DeliveryBundle;
    const res = await device.call("deliver", { body: { grantId, bundles: [bundle] } });
    expect(res.rejected[0]?.reasons).toContain("record-signature-invalid");
  });

  it("rejects a grant signed with the wrong key", async () => {
    const { wallet, device } = await sharedPatient();
    const harborConn = wallet.connections().find((c) => c.organizationId === "org-harbor");
    const northsideConn = wallet.connections().find((c) => c.organizationId === "org-northside");
    const forged = sign(
      {
        type: "grant" as const,
        id: "forged",
        patientRef: northsideConn?.subject as string,
        grantee: { organizationId: "org-northside" },
        categories: ["medications" as const],
        taxonomyVersion: "1.0.0",
        includeSensitive: [],
        purpose: { code: "other" as const, text: "x" },
        issuedAt: t.clock.now().toISOString(),
        expiresAt: new Date(t.clock.now().getTime() + DAY_MS).toISOString(),
      },
      harborConn?.keys.secretKey as string,
    );
    await expect(device.call("submitGrant", { body: { grant: forged } })).rejects.toMatchObject({ status: 422 });
  });
});

describe("retention (ADR-0003 §7)", () => {
  it("expiry is processed by the sweeper at expiry time", async () => {
    const { b, versions } = await sharedPatient({ durationDays: 1 });
    await northside().call("openReceived", { params: { versionId: versions["Latex allergy"] as string } });
    t.clock.advance(DAY_MS - 1000);
    expect(await t.node.sweep()).toEqual([]);
    t.clock.advance(2000);
    expect(await t.node.sweep()).toHaveLength(1);
    const chart = await northside().call("chart", { params: { subject: b.subject } });
    expect(chart.grants[0]?.status).toBe("expired");
    expect(chart.received).toEqual([]);
    const log = await listAudit(t.node.deps.db, "org-northside");
    const sealed = log.filter((e) => e.type === "record-sealed").map((e) => e.details.versionId);
    const deleted = log.filter((e) => e.type === "record-deleted").map((e) => e.details.versionId);
    expect(sealed).toEqual([versions["Latex allergy"]]);
    expect(deleted).toEqual([versions["Peanut allergy"]]);
  });

  it("a later grant unseals what it covers; a narrower replacement drops the rest", async () => {
    const { wallet, b, versions, grantId } = await sharedPatient();
    await northside().call("openReceived", { params: { versionId: versions["Latex allergy"] as string } });
    await northside().call("openReceived", { params: { versionId: versions["Peanut allergy"] as string } });
    await wallet.revoke(grantId);
    expect((await northside().call("chart", { params: { subject: b.subject } })).received).toEqual([]);

    // Share allergies again: sealed versions become visible without re-delivery.
    const again = await wallet.share(
      "org-northside",
      { categories: ["allergies", "medications"], includeSensitive: [], durationDays: 10 },
      { code: "continuity-of-care", text: "Again" },
    );
    let chart = await northside().call("chart", { params: { subject: b.subject } });
    expect(chart.received.map((r) => r.category).sort()).toEqual(["allergies", "allergies", "medications"]);

    // Narrow to medications only: the accessed allergies are sealed again.
    await wallet.replace(again, { categories: ["medications"], includeSensitive: [], durationDays: 10 });
    chart = await northside().call("chart", { params: { subject: b.subject } });
    expect(chart.received.map((r) => r.category)).toEqual(["medications"]);
    expect(chart.grants.find((g) => g.id === again)?.status).toBe("replaced");
  });
});

describe("care team and named clinicians (ADR-0003 §5)", () => {
  it("lets the whole care team read by default", async () => {
    const { versions } = await sharedPatient();
    const r = await nurse().call("openReceived", { params: { versionId: versions["Latex allergy"] as string } });
    expect(r.version.content.title).toBe("Latex allergy");
  });

  it("narrows to the requesting clinician, and audits refused reads", async () => {
    const { versions, wallet } = await sharedPatient({ requesterOnly: true });
    await expect(
      nurse().call("openReceived", { params: { versionId: versions["Latex allergy"] as string } }),
    ).rejects.toMatchObject({
      status: 403,
    });
    await northside().call("openReceived", { params: { versionId: versions["Latex allergy"] as string } });
    await wallet.sync();
    const types = wallet.activity("org-northside").map((e) => e.type);
    expect(types).toContain("access-denied");
    expect(types).toContain("record-accessed");
  });
});

describe("linking (ADR-0007)", () => {
  it("uses each code once, and never reuses a key", async () => {
    const p = await harbor().call("registerPatient", { body: { displayName: "Lee", birthDate: "1990-01-01" } });
    const { code } = await harbor().call("issueLinkCode", { params: { subject: p.subject } });
    const anon = createClient({ baseUrl: t.url });
    const key = "a".repeat(64);
    await anon.call("link", { body: { code, patientKey: key } });
    await expect(anon.call("link", { body: { code, patientKey: "b".repeat(64) } })).rejects.toMatchObject({
      status: 404,
    });
    await expect(harbor().call("issueLinkCode", { params: { subject: p.subject } })).rejects.toMatchObject({
      status: 409,
    });

    const p2 = await northside().call("registerPatient", { body: { displayName: "Lee", birthDate: "1990-01-01" } });
    const { code: code2 } = await northside().call("issueLinkCode", { params: { subject: p2.subject } });
    await expect(anon.call("link", { body: { code: code2, patientKey: key } })).rejects.toMatchObject({ status: 409 });
  });

  it("expires codes", async () => {
    const p = await harbor().call("registerPatient", { body: { displayName: "Kim", birthDate: "1990-01-01" } });
    const { code } = await harbor().call("issueLinkCode", { params: { subject: p.subject } });
    t.clock.advance(16 * 60 * 1000);
    await expect(
      createClient({ baseUrl: t.url }).call("link", { body: { code, patientKey: "c".repeat(64) } }),
    ).rejects.toBeInstanceOf(ApiError);
  });
});

describe("persistence invariants (ADR-0006)", () => {
  it("the database refuses to change signed records, the audit log or the feed", async () => {
    await sharedPatient();
    for (const table of ["record_versions", "audit_events", "feed_entries", "disclosures"]) {
      await expect(t.node.deps.db.query(`UPDATE ${table} SET organization_id = organization_id`)).rejects.toThrow(
        /append-only/,
      );
      await expect(t.node.deps.db.query(`DELETE FROM ${table}`)).rejects.toThrow(/append-only/);
    }
  });

  it("rejects requests that don't match the contract", async () => {
    const res = await fetch(`${t.url}/v1/patients`, {
      method: "POST",
      headers: { authorization: "Bearer dev-okafor", "content-type": "application/json" },
      body: JSON.stringify({ displayName: "" }),
    });
    expect(res.status).toBe(400);
  });
});
