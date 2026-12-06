import { ApiError, createClient } from "@glanis/api-contract";
import { type DeliveryBundle, type Signed, type SigningSeed, sign, type Typed } from "@glanis/domain";
import { MemoryStorage, PatientWallet } from "@glanis/patient-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DAY_MS } from "./clock";
import { listAudit } from "./repos/audit";
import { assertPostQuantumKeys, getHostedOrganization } from "./repos/organizations";
import { startTestNode, type TestNode } from "./testing";

let t: TestNode;
beforeEach(async () => {
  t = await startTestNode();
});
afterEach(() => t.close());

/** Signs a hand-built object: these tests forge bodies the typed API would refuse to build. */
const forge = <T extends Typed>(body: T, seed: string | undefined) =>
  sign(t.node.deps.crypto, body, seed as SigningSeed) as Signed<never>;
const newPatientKey = () => t.node.deps.crypto.generateSigningKeyPair().publicKey;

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
    const forged = forge(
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
      harborConn?.keys.seed,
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

describe("post-quantum keys (ADR-0009)", () => {
  it("refuses a database that still holds pre-ML-DSA-87 organization keys", async () => {
    await expect(assertPostQuantumKeys(t.node.deps.db)).resolves.toBeUndefined();
    await t.node.deps.db.query(
      "INSERT INTO organizations (id, name, public_key, hosted) VALUES ('org-legacy', 'Legacy', $1, false)",
      ["11".repeat(32)],
    );
    await expect(assertPostQuantumKeys(t.node.deps.db)).rejects.toThrow(/org-legacy.*reset this development database/);
  });

  it("keys a patient link by key ID, so a 2592-byte key never needs a B-tree entry", async () => {
    const p = await harbor().call("registerPatient", { body: { displayName: "Ari", birthDate: "1990-01-01" } });
    const { code } = await harbor().call("issueLinkCode", { params: { subject: p.subject } });
    const patientKey = newPatientKey();
    await createClient({ baseUrl: t.url }).call("link", { body: { code, patientKey } });
    const [row] = await t.node.deps.db.query<{ patient_key_id: string }>(
      "SELECT patient_key_id FROM patient_links WHERE subject = $1",
      [p.subject],
    );
    expect(row?.patient_key_id).toBe(t.node.deps.crypto.keyIdOf(patientKey));
  });
});

describe("linking (ADR-0007)", () => {
  it("uses each code once, and never reuses a key", async () => {
    const p = await harbor().call("registerPatient", { body: { displayName: "Lee", birthDate: "1990-01-01" } });
    const { code } = await harbor().call("issueLinkCode", { params: { subject: p.subject } });
    const anon = createClient({ baseUrl: t.url });
    const key = newPatientKey();
    await anon.call("link", { body: { code, patientKey: key } });
    await expect(anon.call("link", { body: { code, patientKey: newPatientKey() } })).rejects.toMatchObject({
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
      createClient({ baseUrl: t.url }).call("link", { body: { code, patientKey: newPatientKey() } }),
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

  it("parses bodies and responses as strict I-JSON (ADR-0009 §4)", async () => {
    const post = (body: string | Uint8Array) =>
      fetch(`${t.url}/v1/patients`, {
        method: "POST",
        headers: { authorization: "Bearer dev-okafor", "content-type": "application/json" },
        body,
      });
    // JSON.parse would keep the last "displayName" and register "Mallory".
    const dup = await post('{"displayName":"Alice","displayName":"Mallory","birthDate":"1990-01-01"}');
    expect(dup.status).toBe(400);
    const issue = async (res: Response) =>
      ((await res.json()) as { error: { details: { code: string }[] } }).error.details[0]?.code;
    expect(await issue(dup)).toBe("duplicate-key");
    const badUtf8 = await post(new Uint8Array([...new TextEncoder().encode('{"displayName":"'), 0xff, 0x22, 0x7d]));
    expect(await issue(badUtf8)).toBe("invalid-utf8");
    expect((await harbor().call("listPatients")).patients.map((p) => p.displayName)).not.toContain("Mallory");

    const forged = createClient({
      baseUrl: t.url,
      fetch: async () => new Response('{"ok":true,"ok":true}', { status: 200 }),
    });
    await expect(forged.call("health")).rejects.toMatchObject({ status: 502, code: "invalid_response" });
    // Invalid UTF-8 must reach the parser as bytes, not as U+FFFD after decoding.
    const mangled = createClient({
      baseUrl: t.url,
      fetch: async () =>
        new Response(new Uint8Array([0x7b, 0x22, 0x6f, 0x6b, 0xff, 0x22, 0x3a, 0x31, 0x7d]), { status: 200 }),
    });
    await expect(mangled.call("health")).rejects.toMatchObject({ status: 502, code: "invalid_response" });
    // A proxy's HTML error page is not the node refusing: never a 4xx the wallet would treat as final.
    const proxy = createClient({
      baseUrl: t.url,
      fetch: async () => new Response("<html>Too Many Requests</html>", { status: 429 }),
    });
    await expect(proxy.call("health")).rejects.toMatchObject({ status: 502, code: "invalid_response" });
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

describe("review fixes", () => {
  it("audits chart views and hides received records from clinicians a grant doesn't name", async () => {
    const { b, versions } = await sharedPatient({ requesterOnly: true });
    const nurseChart = await nurse().call("chart", { params: { subject: b.subject } });
    expect(nurseChart.received).toEqual([]);
    const brandtChart = await northside().call("chart", { params: { subject: b.subject } });
    expect(brandtChart.received.map((r) => r.versionId).sort()).toEqual(
      [versions["Latex allergy"], versions["Peanut allergy"]].sort(),
    );
    const log = await listAudit(t.node.deps.db, "org-northside");
    expect(log.filter((e) => e.type === "chart-viewed").map((e) => e.actor.id)).toEqual(["clin-moreau", "clin-brandt"]);
  });

  it("ignores a manifest older than the one applied", async () => {
    const { wallet, b, device } = await sharedPatient();
    const conn = wallet.connections().find((c) => c.organizationId === "org-northside");
    const manifest = (categories: ("allergies" | "medications")[], issuedAt: string) =>
      forge(
        {
          type: "discovery-manifest" as const,
          organizationId: "org-northside",
          patientRef: b.subject,
          taxonomyVersion: "1.0.0",
          categories,
          issuedAt,
        },
        conn?.keys.seed,
      );
    const current = manifest([], "2026-06-01T10:00:00.000Z");
    await device.call("putManifest", { body: { manifest: current } });
    // Re-sending the current manifest is a no-op; an older one is refused, not silently "accepted".
    await device.call("putManifest", { body: { manifest: current } });
    await expect(
      device.call("putManifest", { body: { manifest: manifest(["medications"], "2026-06-01T09:30:00.000Z") } }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await northside().call("chart", { params: { subject: b.subject } })).manifest?.categories).toEqual([]);
  });

  it("only accepts requested categories from the manifest, and grants that don't widen the request", async () => {
    const { wallet, b } = await sharedPatient();
    await expect(
      northside().call("createAccessRequest", {
        params: { subject: b.subject },
        body: { categories: ["imaging"], purpose: { code: "other", text: "x" }, requestedDurationDays: 7 },
      }),
    ).rejects.toMatchObject({ status: 422 });
    const r = await northside().call("createAccessRequest", {
      params: { subject: b.subject },
      body: { categories: ["medications"], purpose: { code: "other", text: "x" }, requestedDurationDays: 7 },
    });
    await wallet.sync();
    await expect(
      wallet.approve(r.id, { categories: ["medications"], includeSensitive: [], durationDays: 90 }),
    ).rejects.toThrow(/7 days/);
    // A modified app that skips its own check is refused by the node.
    const conn = wallet.connections().find((c) => c.organizationId === "org-northside");
    const device = createClient({ baseUrl: t.url, token: conn?.deviceToken });
    const now = t.clock.now();
    const widened = forge(
      {
        type: "grant" as const,
        id: "widened",
        patientRef: b.subject,
        grantee: { organizationId: "org-northside" },
        categories: ["medications" as const],
        taxonomyVersion: "1.0.0",
        includeSensitive: [],
        purpose: { code: "other" as const, text: "x" },
        issuedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 90 * DAY_MS).toISOString(),
        sourceRequestId: r.id,
      },
      conn?.keys.seed,
    );
    await expect(device.call("submitGrant", { body: { grant: widened } })).rejects.toMatchObject({ status: 422 });
  });

  it("judges each record with every verified label the batch carries for it", async () => {
    const { wallet, grantId, device, versions } = await sharedPatient();
    const harborOrg = await getHostedOrganization(t.node.deps.db, "org-harbor");
    const records = wallet.records();
    const latex = records.find((r) => r.version.header.body.versionId === versions["Latex allergy"]);
    const peanut = records.find((r) => r.version.header.body.versionId === versions["Peanut allergy"]);
    const h = peanut?.version.header.body;
    const label = forge(
      {
        type: "label-assertion" as const,
        organizationId: "org-harbor",
        recordId: h?.recordId as string,
        versionId: h?.versionId as string,
        labels: ["mental-health" as const],
        issuedAt: t.clock.now().toISOString(),
      },
      harborOrg.seed,
    );
    const harborConn = wallet.connections().find((c) => c.organizationId === "org-harbor");
    const base = {
      sourceLink: harborConn?.linkStatement,
      binding: wallet.snapshot.bindings["org-harbor→org-northside"],
      restrictions: [],
    };
    // The assertion about the peanut record rides on the latex bundle.
    const bundles = [
      { ...base, version: latex?.version, labelAssertions: [label] },
      { ...base, version: peanut?.version, labelAssertions: [] },
    ] as DeliveryBundle[];
    const res = await device.call("deliver", { body: { grantId, bundles } });
    expect(res.rejected).toEqual([{ versionId: versions["Peanut allergy"], reasons: ["sensitivity-not-granted"] }]);
  });
});

describe("review fixes, round 2", () => {
  it("never collapses distinct assertions that share a signature value", async () => {
    const { wallet, device, versions } = await sharedPatient();
    const grantId = await wallet.share(
      "org-northside",
      { categories: ["allergies"], includeSensitive: ["hiv-sti"], durationDays: 10 },
      { code: "other", text: "x" },
    );
    const harborOrg = await getHostedOrganization(t.node.deps.db, "org-harbor");
    const peanut = wallet.records().find((r) => r.version.header.body.versionId === versions["Peanut allergy"]);
    const h = peanut?.version.header.body;
    const assertion = (label: "hiv-sti" | "mental-health") =>
      forge(
        {
          type: "label-assertion" as const,
          organizationId: "org-harbor",
          recordId: h?.recordId as string,
          versionId: h?.versionId as string,
          labels: [label],
          issuedAt: t.clock.now().toISOString(),
        },
        harborOrg.seed,
      );
    const covered = assertion("hiv-sti");
    const uncovered = assertion("mental-health");
    // A decoy first signature copied from the other assertion; the real one comes second.
    const disguised = {
      ...uncovered,
      signatures: [covered.signatures[0], ...uncovered.signatures],
    } as typeof uncovered;
    const harborConn = wallet.connections().find((c) => c.organizationId === "org-harbor");
    const res = await device.call("deliver", {
      body: {
        grantId,
        bundles: [
          {
            version: peanut?.version,
            sourceLink: harborConn?.linkStatement,
            binding: wallet.snapshot.bindings["org-harbor→org-northside"],
            labelAssertions: [disguised, covered],
            restrictions: [],
          } as DeliveryBundle,
        ],
      },
    });
    expect(res.rejected[0]?.reasons).toEqual(["sensitivity-not-granted"]);
  });
});

describe("grant replay", () => {
  it("re-submitting an applied grant after it expired returns the original application", async () => {
    const { wallet, device, grantId } = await sharedPatient({ durationDays: 1 });
    const stored = wallet.snapshot.grants[grantId];
    t.clock.advance(2 * DAY_MS);
    const res = await device.call("submitGrant", { body: { grant: stored?.grant as never } });
    expect(res.appliedAt).toBe(stored?.appliedAt);
  });
});

describe("patient app resilience", () => {
  it("retries an approval made offline, and revokes at an online clinic while another is down", async () => {
    let down = (_token: string | undefined) => false;
    const flaky: typeof fetch = async (input, init) => {
      const auth = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "");
      if (down(auth)) throw new TypeError("network unreachable");
      return fetch(input, init);
    };
    const wallet = await PatientWallet.open(new MemoryStorage(), { now: () => t.clock.now(), fetch: flaky });
    const a = await harbor().call("registerPatient", { body: { displayName: "Ana", birthDate: "1980-01-01" } });
    await wallet.link(t.url, (await harbor().call("issueLinkCode", { params: { subject: a.subject } })).code);
    const d = await harbor().call("createDraft", {
      params: { subject: a.subject },
      body: { category: "allergies", labels: [], content: { title: "Latex" } },
    });
    await harbor().call("signOffDraft", { params: { draftId: d.id } });
    const b = await northside().call("registerPatient", { body: { displayName: "Ana", birthDate: "1980-01-01" } });
    await wallet.link(t.url, (await northside().call("issueLinkCode", { params: { subject: b.subject } })).code);
    const r = await northside().call("createAccessRequest", {
      params: { subject: b.subject },
      body: { categories: ["allergies"], purpose: { code: "other", text: "x" }, requestedDurationDays: 7 },
    });
    await wallet.sync();

    down = () => true;
    const grantId = await wallet.approve(r.id, wallet.defaultChoices(r.id));
    expect(wallet.grants()[0]?.status).toBe("pending");
    expect(wallet.snapshot.requests[r.id]?.state).toBe("approved");

    down = () => false;
    await wallet.sync();
    expect(wallet.grants()[0]?.status).toBe("active");
    expect((await northside().call("chart", { params: { subject: b.subject } })).received).toHaveLength(1);

    const harborToken = wallet.connections().find((c) => c.organizationId === "org-harbor")?.deviceToken;
    down = () => true;
    expect((await wallet.revoke(grantId)).applied).toBe(false);
    expect(wallet.grants()[0]?.status).toBe("revocation-pending");
    down = (token) => token === harborToken;
    await expect(wallet.sync()).rejects.toThrow(/network unreachable/);
    expect(wallet.grants()[0]?.status).toBe("revoked");
  });

  it("settles decisions that never reached the clinic", async () => {
    let offline = false;
    const flaky: typeof fetch = async (input, init) => {
      if (offline) throw new TypeError("network unreachable");
      return fetch(input, init);
    };
    const { b } = await sharedPatient();
    const wallet = await PatientWallet.open(new MemoryStorage(), { now: () => t.clock.now(), fetch: flaky });
    const p = await northside().call("registerPatient", { body: { displayName: "Bo", birthDate: "1990-01-01" } });
    await wallet.link(t.url, (await northside().call("issueLinkCode", { params: { subject: p.subject } })).code);
    const ask = () =>
      northside().call("createAccessRequest", {
        params: { subject: p.subject },
        body: { categories: [], purpose: { code: "other", text: "x" }, requestedDurationDays: 1 },
      });
    const [r1, r2, r3] = [await ask(), await ask(), await ask()];
    await wallet.sync();
    void b;

    // A decline made offline is retried, and the node's acknowledgement settles it.
    offline = true;
    await wallet.decline(r1.id);
    offline = false;
    await wallet.sync();
    expect(wallet.snapshot.requests[r1.id]?.declineAppliedAt).not.toBeNull();
    expect(
      (await northside().call("chart", { params: { subject: p.subject } })).requests.find((r) => r.id === r1.id)
        ?.status,
    ).toBe("declined");

    // An approval that expires before reaching the clinic re-opens the request.
    offline = true;
    await wallet.approve(r2.id, { categories: ["allergies"], includeSensitive: [], durationDays: 1 });
    t.clock.advance(DAY_MS + 1000);
    offline = false;
    await wallet.sync();
    expect(wallet.snapshot.requests[r2.id]?.state).toBe("pending");

    // Revoking a grant the clinic never acknowledged: it stays pending while a submission could
    // still land, and settles once the grant has expired unacknowledged in a fully read feed.
    offline = true;
    const g3 = await wallet.approve(r3.id, { categories: ["allergies"], includeSensitive: [], durationDays: 1 });
    await wallet.revoke(g3);
    offline = false;
    await wallet.sync();
    expect(wallet.grants().find((g) => g.grant.body.id === g3)?.status).toBe("revocation-pending");
    t.clock.advance(DAY_MS + 1000);
    await wallet.sync();
    // It never existed at the clinic: forgotten, and the request is open again.
    expect(wallet.grants().find((g) => g.grant.body.id === g3)).toBeUndefined();
    expect(wallet.snapshot.requests[r3.id]?.state).toBe("pending");
  });
});

describe("concurrency", () => {
  it("reads, sign-offs and a revocation running together all complete", async () => {
    const { wallet, a, b, versions, grantId } = await sharedPatient();
    const draft = await harbor().call("createDraft", {
      params: { subject: a.subject },
      body: { category: "vitals", labels: [], content: { title: "BP 120/80" } },
    });
    const results = await Promise.allSettled([
      ...Array.from({ length: 4 }, () =>
        northside().call("openReceived", { params: { versionId: versions["Latex allergy"] as string } }),
      ),
      ...Array.from({ length: 3 }, () => northside().call("chart", { params: { subject: b.subject } })),
      harbor().call("signOffDraft", { params: { draftId: draft.id } }),
      wallet.revoke(grantId),
    ]);
    // Reads racing the revocation may legitimately find the record gone (404); nothing may fail otherwise.
    for (const r of results) {
      if (r.status === "rejected") expect(r.reason).toMatchObject({ status: 404 });
    }
    expect(wallet.grants()[0]?.status).toBe("revoked");
  });
});

describe("council review fixes", () => {
  it("hides a named-clinician grant, including its categories, from the rest of the care team", async () => {
    const { b } = await sharedPatient({ requesterOnly: true });
    expect((await nurse().call("chart", { params: { subject: b.subject } })).grants).toEqual([]);
    expect((await northside().call("chart", { params: { subject: b.subject } })).grants).toHaveLength(1);
  });

  it("keeps labels that arrive with a redelivery, and re-evaluates access", async () => {
    const { wallet, grantId, device, versions, b } = await sharedPatient();
    const harborOrg = await getHostedOrganization(t.node.deps.db, "org-harbor");
    const latex = wallet.records().find((r) => r.version.header.body.versionId === versions["Latex allergy"]);
    const h = latex?.version.header.body;
    const label = forge(
      {
        type: "label-assertion" as const,
        organizationId: "org-harbor",
        recordId: h?.recordId as string,
        versionId: h?.versionId as string,
        labels: ["mental-health" as const],
        issuedAt: t.clock.now().toISOString(),
      },
      harborOrg.seed,
    );
    const harborConn = wallet.connections().find((c) => c.organizationId === "org-harbor");
    const res = await device.call("deliver", {
      body: {
        grantId,
        bundles: [
          {
            version: latex?.version,
            sourceLink: harborConn?.linkStatement,
            binding: wallet.snapshot.bindings["org-harbor→org-northside"],
            labelAssertions: [label],
            restrictions: [],
          } as DeliveryBundle,
        ],
      },
    });
    // The grant doesn't include mental-health: refused, and the held copy no longer qualifies either.
    expect(res.rejected[0]?.reasons).toEqual(["sensitivity-not-granted"]);
    const chart = await northside().call("chart", { params: { subject: b.subject } });
    expect(chart.received.map((r) => r.versionId)).toEqual([versions["Peanut allergy"]]);
    // The unread copy was deleted, but the label outlives it: replaying the record without it fails.
    const replay = await device.call("deliver", {
      body: {
        grantId,
        bundles: [
          {
            version: latex?.version,
            sourceLink: harborConn?.linkStatement,
            binding: wallet.snapshot.bindings["org-harbor→org-northside"],
            labelAssertions: [],
            restrictions: [],
          } as DeliveryBundle,
        ],
      },
    });
    expect(replay.rejected[0]?.reasons).toEqual(["sensitivity-not-granted"]);
  });

  it("records a first delivery as disclosed under every grant that covers it", async () => {
    const { wallet, a, b } = await sharedPatient();
    const second = await wallet.share(
      "org-northside",
      { categories: ["allergies"], includeSensitive: [], durationDays: 5 },
      { code: "other", text: "second" },
    );
    const d = await harbor().call("createDraft", {
      params: { subject: a.subject },
      body: { category: "allergies", labels: [], content: { title: "Bee sting allergy" } },
    });
    await harbor().call("signOffDraft", { params: { draftId: d.id } });
    await wallet.sync();
    const chart = await northside().call("chart", { params: { subject: b.subject } });
    expect(chart.grants.find((g) => g.id === second)?.deliveredCount).toBe(3);
    expect(chart.grants.filter((g) => g.status === "active").every((g) => g.deliveredCount === 3)).toBe(true);
  });

  it("processes an overdue expiry before applying a new grant", async () => {
    const { wallet } = await sharedPatient({ durationDays: 1 });
    t.clock.advance(2 * DAY_MS); // the sweeper has not run
    await wallet.share(
      "org-northside",
      { categories: ["allergies"], includeSensitive: [], durationDays: 5 },
      { code: "other", text: "again" },
    );
    const types = (await listAudit(t.node.deps.db, "org-northside")).map((e) => e.type);
    const expired = types.indexOf("grant-expired");
    expect(expired).toBeGreaterThan(-1);
    expect(types.indexOf("record-deleted")).toBeGreaterThan(expired);
    expect(types.lastIndexOf("grant-applied")).toBeGreaterThan(types.indexOf("record-deleted"));
  });

  it("reports what expiry sealed or deleted when a revocation finds the grant overdue", async () => {
    const { wallet, grantId, versions } = await sharedPatient({ durationDays: 1 });
    await northside().call("openReceived", { params: { versionId: versions["Latex allergy"] as string } });
    t.clock.advance(2 * DAY_MS); // the sweeper has not run
    expect(await wallet.revoke(grantId)).toEqual({
      applied: true,
      sealed: [versions["Latex allergy"]],
      deleted: [versions["Peanut allergy"]],
    });
  });

  it("records carried-over versions as disclosed under a replacement grant", async () => {
    const { wallet, b, grantId } = await sharedPatient();
    const replacement = await wallet.replace(grantId, {
      categories: ["allergies"],
      includeSensitive: [],
      durationDays: 5,
    });
    const chart = await northside().call("chart", { params: { subject: b.subject } });
    expect(chart.grants.find((g) => g.id === replacement)?.deliveredCount).toBe(2);
  });

  it("refuses malformed patient keys, audits link codes and bounds request bodies", async () => {
    const p = await harbor().call("registerPatient", { body: { displayName: "Kai", birthDate: "1990-01-01" } });
    const { code } = await harbor().call("issueLinkCode", { params: { subject: p.subject } });
    // An Ed25519-sized key, and an ML-DSA-87-sized string that is not canonical base64url.
    for (const patientKey of [`01${"00".repeat(31)}`, `${"A".repeat(3455)}+`]) {
      const res = await fetch(`${t.url}/v1/links`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, patientKey }),
      });
      expect(res.status).toBe(400);
    }
    const log = await listAudit(t.node.deps.db, "org-harbor");
    expect(log.find((e) => e.type === "link-code-issued")?.actor.id).toBe("clin-okafor");
    const res = await fetch(`${t.url}/v1/patients`, {
      method: "POST",
      headers: { authorization: "Bearer dev-okafor", "content-type": "application/json" },
      body: JSON.stringify({ displayName: "x".repeat(300_000), birthDate: "1990-01-01" }),
    });
    expect(res.status).toBe(413);
  });
});
