import { ApiError, createClient } from "@glanis/api-contract";
import {
  ClinicianId,
  OrganizationId,
  type Signed,
  type SigningSeed,
  Subject,
  sign,
  type Typed,
  type VersionId,
} from "@glanis/domain";
import { bindingKey, PatientWallet } from "@glanis/patient-core";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OrgSignerMemoryLive } from "../crypto/org-signer-memory";
import { initAuditHead, listAudit } from "../repos/audit";
import { addKnownOrganization, assertPostQuantumKeys, createClinician } from "../repos/organizations";
import { getPatient } from "../repos/patients";
import { batch, query } from "../repos/query";
import { DAY_MS, orgRead, orgTransaction, setOrgContext } from "../services/context";
import { newRecord, publishBatch } from "../services/encounters/publication";
import { hashSecret } from "../tokens";
import { openMemoryWallet, startTestNode, type TestNode, walletSeed } from "./testing";

let t: TestNode;
beforeEach(async () => {
  t = await startTestNode();
});
afterEach(() => t.close());

/** Signs a hand-built object: these tests forge bodies the typed API would refuse to build. */
const forge = <T extends Typed>(body: T, seed: string | undefined) =>
  sign(t.node.crypto, body, seed as SigningSeed) as Signed<never>;
const signAsOrg = <T extends Typed>(orgId: string, body: T) =>
  t.node.runEffect(t.node.orgSigner.sign(OrganizationId.make(orgId), body));
const auditLog = (orgId: string) => t.node.runEffect(orgRead(orgId, listAudit(orgId)));
const newPatientKey = () => t.node.crypto.generateSigningKeyPair().publicKey;

const harbor = () => t.clinician("dev-okafor");
const northside = () => t.clinician("dev-brandt");
const nurse = () => t.clinician("dev-moreau");

/** A patient linked to both organizations, with records at Harbor and an active Northside grant on allergies. */
async function sharedPatient(opts: { requesterOnly?: boolean; durationDays?: number } = {}) {
  const wallet = await openMemoryWallet({ now: () => t.clock.now(), fetch: t.fetch });
  const a = await harbor().clinician.registerPatient({
    payload: { displayName: "Sam Ortiz", birthDate: "1975-02-01" },
  });
  await wallet.link(t.url, (await harbor().clinician.issueLinkCode({ params: { subject: a.subject } })).code);
  const versions: Record<string, VersionId> = {};
  for (const [category, title] of [
    ["allergies", "Latex allergy"],
    ["allergies", "Peanut allergy"],
    ["medications", "Metformin"],
  ] as const) {
    const d = await harbor().clinician.createDraft({
      params: { subject: a.subject },
      payload: { clientDraftId: globalThis.crypto.randomUUID(), category, labels: [], content: { title } },
    });
    versions[title] = (
      await harbor().clinician.signOffDraft({ params: { draftId: d.id }, payload: { expectedRevision: d.revision } })
    ).header.body.versionId;
  }
  const b = await northside().clinician.registerPatient({
    payload: { displayName: "Sam Ortiz", birthDate: "1975-02-01" },
  });
  await wallet.link(t.url, (await northside().clinician.issueLinkCode({ params: { subject: b.subject } })).code);
  const r = await northside().clinician.createAccessRequest({
    params: { subject: b.subject },
    payload: {
      categories: ["allergies"],
      sensitivityScopes: [],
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
  const device = t.client(northsideConn?.deviceToken);
  return { wallet, a, b, versions, grantId, device };
}

describe("consent boundary", () => {
  it("keeps each organization's patients and records to itself", async () => {
    const { a } = await sharedPatient();
    await expect(northside().clinician.chart({ params: { subject: a.subject } })).rejects.toMatchObject({
      status: 404,
    });
    const harborChart = await harbor().clinician.chart({ params: { subject: a.subject } });
    expect(harborChart.records).toHaveLength(3);
  });

  it("requires a link before any request", async () => {
    const p = await northside().clinician.registerPatient({ payload: { displayName: "New", birthDate: "2000-01-01" } });
    await expect(
      northside().clinician.createAccessRequest({
        params: { subject: p.subject },
        payload: {
          categories: ["allergies"],
          sensitivityScopes: [],
          purpose: { code: "other", text: "x" },
          requestedDurationDays: 1,
        },
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("rejects unauthenticated calls", async () => {
    await expect(t.client().clinician.listPatients()).rejects.toMatchObject({ status: 401 });
    await expect(t.client("nope").device.feed({ query: {} })).rejects.toMatchObject({ status: 401 });
  });
});

describe("chart", () => {
  it("returns records, received records, grants, drafts, holds and a retraction together", async () => {
    const { wallet, b, versions, grantId } = await sharedPatient();
    const params = { subject: b.subject };
    const at = t.clock.now().toISOString();
    const api = northside().clinician;
    await t.clinician("dev-admin").terminology.putClinicalSettings({
      payload: { terminologyRegion: "eu", unitSystem: "metric", resultRelease: "clinician-review", resultHoldDays: 2 },
    });
    const draft = (category: "conditions" | "results", title: string) =>
      api.createDraft({
        params,
        payload: { clientDraftId: globalThis.crypto.randomUUID(), category, labels: [], content: { title } },
      });
    const signed = async (category: "conditions" | "results", title: string) => {
      const d = await draft(category, title);
      t.clock.advance(1000);
      return api.signOffDraft({ params: { draftId: d.id }, payload: { expectedRevision: d.revision } });
    };
    const kept = await signed("conditions", "Asthma");
    const retracted = await signed("conditions", "Filed on the wrong chart");
    const result = await signed("results", "Lipid panel");
    await northside().encounters.retractRecord({
      params: { recordId: retracted.header.body.recordId },
      payload: { status: "retracted-wrong-patient", reason: "Wrong chart" },
    });
    const older = await draft("conditions", "Eczema");
    t.clock.advance(1000);
    const newer = await draft("conditions", "Psoriasis");

    const { received, summary, ...chart } = await api.chart({ params });
    expect(summary).toEqual(await northside().encounters.clinicalSummary({ params }));
    expect(chart).toEqual({
      patient: { ...b, linked: true, linkGeneration: 1 },
      records: [result, kept].map(({ header, content }) => ({ header: { body: header.body }, content })),
      recordStatuses: [
        {
          type: "status",
          status: "retracted-wrong-patient",
          organizationId: "org-northside",
          recordId: retracted.header.body.recordId,
          issuedAt: result.header.body.signedOffAt,
        },
      ],
      drafts: [newer, older],
      grants: [
        {
          id: grantId,
          categories: ["allergies"],
          includeSensitive: [],
          clinicianId: null,
          status: "active",
          issuedAt: at,
          expiresAt: new Date(Date.parse(at) + 30 * DAY_MS).toISOString(),
          deliveredCount: 2,
          lastDeliveryAt: at,
        },
      ],
      manifest: { categories: ["allergies", "medications"], issuedAt: at },
      requests: [
        {
          id: expect.any(String),
          categories: ["allergies"],
          sensitivityScopes: [],
          purpose: { code: "continuity-of-care", text: "Admission" },
          requestedDurationDays: 30,
          status: "granted",
          createdAt: at,
          requester: "Dr. Lucas Brandt",
        },
      ],
      resultHolds: [
        {
          recordId: result.header.body.recordId,
          versionId: result.header.body.versionId,
          releaseAt: new Date(Date.parse(result.header.body.signedOffAt) + 2 * DAY_MS).toISOString(),
        },
      ],
    });
    // Both arrived at the same instant, so their order is free.
    const allergies = wallet.records().filter((r) => r.version.header.body.category === "allergies");
    expect(allergies.map((r) => r.version.header.body.versionId).sort()).toEqual(
      [versions["Latex allergy"], versions["Peanut allergy"]].sort(),
    );
    expect(received).toHaveLength(2);
    expect(received).toEqual(
      expect.arrayContaining(
        allergies.map(({ version: { header } }) => ({
          versionId: header.body.versionId,
          recordId: header.body.recordId,
          category: "allergies",
          sourceOrganization: { id: "org-harbor", name: "Harbor Family Clinic" },
          signedOffAt: at,
          receivedAt: at,
        })),
      ),
    );
  });

  it("answers 404 for an unknown patient and audits nothing", async () => {
    const before = await auditLog("org-northside");
    await expect(
      northside().clinician.chart({ params: { subject: Subject.make("no-such-patient") } }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await auditLog("org-northside")).toEqual(before);
  });
});

describe("query batch", () => {
  it("rolls back on a failing statement and leaves the pooled connection usable", async () => {
    // One connection, so the later calls run on the one the batch failed on.
    vi.stubEnv("DATABASE_POOL_MAX", "1");
    const node = await startTestNode();
    try {
      const org = "org-northside";
      const doctor = node.clinician("dev-brandt").clinician;
      const { subject } = await doctor.registerPatient({ payload: { displayName: "Ada", birthDate: "1990-01-01" } });
      const backend = Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`,
      );
      const before = await node.node.runEffect(backend);
      const rename = query(
        (sql) => sql`UPDATE patients SET display_name = 'Changed' WHERE organization_id = ${org} RETURNING subject`,
        (rows) => rows.length,
      );
      const broken = query(
        (sql) => sql`SELECT * FROM no_such_table`,
        (rows) => rows,
      );
      await expect(
        node.node.runEffect(orgTransaction(org, batch([rename, broken, getPatient(org, subject)]))),
      ).rejects.toThrow();
      expect(await node.node.runEffect(backend)).toEqual(before);
      // The next transaction gets the clinic lock back and sees none of the batch.
      expect((await doctor.chart({ params: { subject } })).patient.displayName).toBe("Ada");
      expect(await node.node.runEffect(orgTransaction(org, batch([rename, getPatient(org, subject)])))).toMatchObject([
        1,
        { displayName: "Changed" },
      ]);
    } finally {
      vi.unstubAllEnvs();
      await node.close();
    }
  });
});

describe("ingest re-checks everything", () => {
  it("rejects records outside the grant even when the app sends them", async () => {
    const { wallet, grantId, device, versions } = await sharedPatient();
    const med = wallet.records().find((r) => r.version.header.body.versionId === versions.Metformin);
    const allergyBundle = wallet.snapshot.bindings[bindingKey("org-harbor", "org-northside")];
    const harborConn = wallet.connections().find((c) => c.organizationId === "org-harbor");
    const res = await device.device.deliver({
      payload: {
        grantId,
        proofs: [{ sourceLink: harborConn?.linkStatement as never, binding: allergyBundle as never }],
        bundles: [{ version: med?.version as never, proofIndex: 0 }],
      },
    });
    expect(res.accepted).toEqual([]);
    expect(res.rejected[0]?.reasons).toEqual(["category-not-granted"]);
  });

  it("rejects tampered content", async () => {
    const { wallet, grantId, device, versions } = await sharedPatient();
    const latex = wallet.records().find((r) => r.version.header.body.versionId === versions["Latex allergy"]);
    const harborConn = wallet.connections().find((c) => c.organizationId === "org-harbor");
    const res = await device.device.deliver({
      payload: {
        grantId,
        proofs: [
          {
            sourceLink: harborConn?.linkStatement as never,
            binding: wallet.snapshot.bindings[bindingKey("org-harbor", "org-northside")] as never,
          },
        ],
        bundles: [{ version: { ...latex?.version, content: { title: "No known allergies" } } as never, proofIndex: 0 }],
      },
    });
    expect(res.rejected[0]?.reasons).toContain("record-signature-invalid");
  });

  it("rejects a grant signed with the wrong key", async () => {
    const { wallet, device } = await sharedPatient();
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
      await walletSeed(wallet, "org-harbor"),
    );
    await expect(device.device.submitGrant({ payload: { grant: forged } })).rejects.toMatchObject({ status: 422 });
  });
});

describe("signed status notices", () => {
  it("relays after locking between recipient acceptance and the delivery response", async () => {
    const { wallet, versions } = await sharedPatient();
    const recordId = wallet.records().find((r) => r.version.header.body.versionId === versions.Metformin)?.version
      .header.body.recordId;
    if (!recordId) throw new Error("Missing medication");
    const original = t.node.fetch;
    const requests = vi.spyOn(t.node, "fetch").mockImplementation(async (req) => {
      const response = await original(req);
      if (req.url.endsWith("/deliveries") && response.ok) {
        await wallet.close();
        throw new Error("Locked before response");
      }
      return response;
    });
    await wallet.share(
      "org-northside",
      { categories: ["medications"], includeSensitive: [], durationDays: 1 },
      { code: "continuity-of-care", text: "Medication review" },
    );
    expect(wallet.isClosed).toBe(true);
    requests.mockRestore();
    await harbor().encounters.retractRecord({
      params: { recordId },
      payload: { status: "retracted-wrong-patient", reason: "Misfiled" },
    });
    const reopened = await PatientWallet.open(wallet.internals.services, { now: () => t.clock.now(), fetch: t.fetch });
    await reopened.sync();
    expect((await auditLog("org-northside")).filter((e) => e.type === "record-status-received")).toHaveLength(1);
  });

  it("does not relay or accept a notice for an undisclosed record", async () => {
    const { wallet, device, versions } = await sharedPatient();
    const medication = wallet.records().find((r) => r.version.header.body.versionId === versions.Metformin);
    if (!medication) throw new Error("Missing medication");
    const { recordId, organizationId } = medication.version.header.body;
    await wallet.sync();
    // The grant expires during the durable write. Final eligibility skips dispatch.
    const target = wallet.snapshot.connections["org-northside"];
    const repo = wallet.internals.services.repo;
    const commit = repo.commit;
    const staged = () =>
      Object.values(target?.expectedReceipts ?? {})
        .flat()
        .includes(JSON.stringify([organizationId, recordId, null]));
    const writes = vi.spyOn(repo, "commit").mockImplementation((changes) => {
      if (staged()) t.clock.advance(DAY_MS + 1000);
      return commit(changes);
    });
    const requests = vi.spyOn(t.node, "fetch");
    await wallet.share(
      "org-northside",
      { categories: ["medications"], includeSensitive: [], durationDays: 1 },
      { code: "continuity-of-care", text: "Medication review" },
    );
    writes.mockRestore();
    expect(staged()).toBe(true);
    expect(requests.mock.calls.some(([req]) => req.url.endsWith("/deliveries"))).toBe(false);
    const delivery = wallet.snapshot.activity["org-northside"]?.find((e) => e.type === "records-delivered");
    if (!delivery || !Array.isArray(delivery.details.receipts)) throw new Error("Missing delivery");
    // Even a recipient claiming the exact identifiers lacks the signed header.
    delivery.details.receipts.push(JSON.stringify([organizationId, recordId, null]));
    await harbor().encounters.retractRecord({
      params: { recordId },
      payload: { status: "retracted-wrong-patient", reason: "Private" },
    });
    await wallet.sync();
    const notice = wallet.snapshot.connections["org-harbor"]?.notices?.[0];
    if (!notice) throw new Error("Missing notice");
    expect(requests.mock.calls.some(([req]) => req.url.endsWith("/received-status"))).toBe(false);
    await expect(device.device.receiveStatus({ payload: notice })).rejects.toMatchObject({ status: 404 });
    expect((await auditLog("org-northside")).some((e) => e.type === "record-status-received")).toBe(false);
  });

  it.each(["active", "revoked", "expired"])(
    "withdraws a disclosed version under an %s grant and refuses replay",
    async (state) => {
      const { wallet, b, versions, grantId, device } = await sharedPatient({ durationDays: 1 });
      const version = wallet
        .records()
        .find((r) => r.version.header.body.versionId === versions["Latex allergy"])?.version;
      if (!version) throw new Error("Missing version");
      const { recordId, versionId } = version.header.body;
      const open = () => northside().clinician.openReceived({ params: { versionId } });
      await open();
      if (state === "revoked") await wallet.revoke(grantId);
      if (state === "expired") {
        t.clock.advance(DAY_MS + 1000);
        await t.node.sweep();
      }
      const status = state === "active" ? "entered-in-error" : "retracted-wrong-patient";
      await harbor().encounters.retractRecord({
        params: { recordId },
        payload: { status, versionId, reason: "Private reason" },
      });
      await wallet.sync();
      await wallet.sync();
      await expect(open()).rejects.toMatchObject({ status: 404 });
      const received = (await auditLog("org-northside")).filter((e) => e.type === "record-status-received");
      expect(received).toHaveLength(1);
      expect(received[0]?.details.status).toBe(status);
      expect(JSON.stringify(received)).not.toMatch(/Private reason|Latex/);
      const source = wallet.connections().find((c) => c.organizationId === "org-harbor");
      const notice = source?.notices?.[0];
      if (!source || !notice) throw new Error("Missing signed notice");
      await device.device.receiveStatus({ payload: notice });
      await expect(
        device.device.receiveStatus({
          payload: { ...notice, body: { ...notice.body, issuedAt: "2020-05-01T00:00:00.000Z" } },
        }),
      ).rejects.toMatchObject({ status: 422 });
      expect((await auditLog("org-northside")).filter((e) => e.type === "record-status-received")).toHaveLength(1);
      const activeId =
        state === "active"
          ? grantId
          : await wallet.share(
              "org-northside",
              { categories: ["allergies"], includeSensitive: [], durationDays: 3 },
              { code: "continuity-of-care", text: "New grant" },
            );
      const replay = await device.device.deliver({
        payload: {
          grantId: activeId,
          proofs: [
            {
              sourceLink: source.linkStatement,
              binding: wallet.snapshot.bindings[bindingKey("org-harbor", "org-northside")] as never,
            },
          ],
          bundles: [{ version, proofIndex: 0 }],
        },
      });
      expect(replay.rejected).toEqual([{ versionId, reasons: ["record-retracted"] }]);
      const chart = await northside().clinician.chart({ params: { subject: b.subject } });
      expect(chart.received.map((r) => r.versionId)).toEqual([versions["Peanut allergy"]]);
    },
  );
});

describe("retention", () => {
  it("expiry is processed by the sweeper at expiry time", async () => {
    const { b, versions } = await sharedPatient({ durationDays: 1 });
    await northside().clinician.openReceived({ params: { versionId: versions["Latex allergy"] as VersionId } });
    t.clock.advance(DAY_MS - 1000);
    expect(await t.node.sweep()).toEqual([]);
    t.clock.advance(2000);
    expect(await t.node.sweep()).toHaveLength(1);
    const chart = await northside().clinician.chart({ params: { subject: b.subject } });
    expect(chart.grants[0]?.status).toBe("expired");
    expect(chart.received).toEqual([]);
    const log = await auditLog("org-northside");
    const sealed = log.filter((e) => e.type === "record-sealed").map((e) => e.details.versionId);
    const deleted = log.filter((e) => e.type === "record-deleted").map((e) => e.details.versionId);
    expect(sealed).toEqual([versions["Latex allergy"]]);
    expect(deleted).toEqual([versions["Peanut allergy"]]);
  });

  it("a later grant unseals what it covers; a narrower replacement drops the rest", async () => {
    const { wallet, b, versions, grantId } = await sharedPatient();
    await northside().clinician.openReceived({ params: { versionId: versions["Latex allergy"] as VersionId } });
    await northside().clinician.openReceived({ params: { versionId: versions["Peanut allergy"] as VersionId } });
    await wallet.revoke(grantId);
    expect((await northside().clinician.chart({ params: { subject: b.subject } })).received).toEqual([]);

    // Share allergies again: sealed versions become visible without re-delivery.
    const again = await wallet.share(
      "org-northside",
      { categories: ["allergies", "medications"], includeSensitive: [], durationDays: 10 },
      { code: "continuity-of-care", text: "Again" },
    );
    let chart = await northside().clinician.chart({ params: { subject: b.subject } });
    expect(chart.received.map((r) => r.category).sort()).toEqual(["allergies", "allergies", "medications"]);

    // Narrow to medications only: the accessed allergies are sealed again.
    await wallet.replace(again, { categories: ["medications"], includeSensitive: [], durationDays: 10 });
    chart = await northside().clinician.chart({ params: { subject: b.subject } });
    expect(chart.received.map((r) => r.category)).toEqual(["medications"]);
    expect(chart.grants.find((g) => g.id === again)?.status).toBe("replaced");
  });
});

describe("care team and named clinicians", () => {
  it("lets the whole care team read by default", async () => {
    const { versions } = await sharedPatient();
    const r = await nurse().clinician.openReceived({ params: { versionId: versions["Latex allergy"] as VersionId } });
    expect(r.version.content.title).toBe("Latex allergy");
  });

  it("narrows to the requesting clinician, and audits refused reads", async () => {
    const { versions, wallet } = await sharedPatient({ requesterOnly: true });
    await expect(
      nurse().clinician.openReceived({ params: { versionId: versions["Latex allergy"] as VersionId } }),
    ).rejects.toMatchObject({
      status: 403,
    });
    await northside().clinician.openReceived({ params: { versionId: versions["Latex allergy"] as VersionId } });
    await wallet.sync();
    const types = wallet.activity("org-northside").map((e) => e.type);
    expect(types).toContain("access-denied");
    expect(types).toContain("record-accessed");
  });
});

describe("organizations hosted elsewhere", () => {
  it("never signs or publishes a record for one", async () => {
    const organizationId = OrganizationId.make("org-elsewhere");
    const publicKey = newPatientKey();
    await t.node.runEffect(
      Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql.withTransaction(
          Effect.gen(function* () {
            yield* addKnownOrganization({
              id: organizationId,
              name: "Elsewhere",
              keyId: t.node.crypto.keyIdOf(publicKey),
              publicKey,
              validFrom: t.clock.now().toISOString(),
            });
            yield* initAuditHead(organizationId);
            yield* createClinician({
              id: ClinicianId.make("clin-elsewhere"),
              organizationId,
              displayName: "Dr. Elsewhere",
              role: "physician",
              tokenHash: hashSecret(t.node.crypto, "elsewhere-token"),
            });
          }),
        ),
      ),
    );
    const api = t.clinician("elsewhere-token").clinician;
    const { subject } = await api.registerPatient({ payload: { displayName: "Kai", birthDate: "1990-01-01" } });
    const draft = await api.createDraft({
      params: { subject },
      payload: {
        clientDraftId: globalThis.crypto.randomUUID(),
        category: "allergies",
        labels: [],
        content: { title: "Latex allergy" },
      },
    });
    // Core answers 500, which the typed client reports as an undeclared status.
    await expect(
      api.signOffDraft({ params: { draftId: draft.id }, payload: { expectedRevision: draft.revision } }),
    ).rejects.toMatchObject({ status: 502 });

    const principal = {
      kind: "clinician",
      clinicianId: ClinicianId.make("clin-elsewhere"),
      organizationId,
      displayName: "Dr. Elsewhere",
      role: "physician",
    } as const;
    const at = t.clock.now().toISOString();
    const note = () => newRecord("allergies", [], { title: "Latex allergy" });
    for (const pubs of [[note()], [note(), note()]]) {
      await expect(
        t.node.runEffect(orgTransaction(organizationId, publishBatch(principal, subject, pubs, at, at))),
      ).rejects.toThrow(/org-elsewhere/);
    }

    const chart = await api.chart({ params: { subject } });
    expect(chart.records).toEqual([]);
    expect(chart.drafts.map((d) => d.id)).toEqual([draft.id]);
  });
});

describe("post-quantum keys", () => {
  it("refuses a database that still holds pre-ML-DSA-87 organization keys", async () => {
    await expect(t.node.runEffect(assertPostQuantumKeys)).resolves.toBeUndefined();
    await t.node.runEffect(
      Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql.withTransaction(
          Effect.gen(function* () {
            yield* setOrgContext("org-legacy");
            yield* sql`INSERT INTO organizations (id, name, public_key, hosted) VALUES ('org-legacy', 'Legacy', ${"11".repeat(32)}, false)`;
          }),
        ),
      ),
    );
    await expect(t.node.runEffect(assertPostQuantumKeys)).rejects.toThrow(
      /org-legacy.*reset this development database/,
    );
  });

  it("keys a patient link by key ID, so a 2592-byte key never needs a B-tree entry", async () => {
    const p = await harbor().clinician.registerPatient({ payload: { displayName: "Ari", birthDate: "1990-01-01" } });
    const { code } = await harbor().clinician.issueLinkCode({ params: { subject: p.subject } });
    const patientKey = newPatientKey();
    await t.client().public.link({ payload: { code, patientKey } });
    const [row] = await t.node.runEffect(
      orgRead(
        "org-harbor",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) =>
            sql<{ patient_key_id: string }>`SELECT patient_key_id FROM patient_links WHERE subject = ${p.subject}`,
        ),
      ),
    );
    expect(row?.patient_key_id).toBe(t.node.crypto.keyIdOf(patientKey));
  });
});

describe("linking", () => {
  it("uses each code once, and never reuses a key", async () => {
    const p = await harbor().clinician.registerPatient({ payload: { displayName: "Lee", birthDate: "1990-01-01" } });
    const { code } = await harbor().clinician.issueLinkCode({ params: { subject: p.subject } });
    const anon = t.client();
    const key = newPatientKey();
    await anon.public.link({ payload: { code, patientKey: key } });
    await expect(anon.public.link({ payload: { code, patientKey: newPatientKey() } })).rejects.toMatchObject({
      status: 404,
    });
    await expect(harbor().clinician.issueLinkCode({ params: { subject: p.subject } })).rejects.toMatchObject({
      status: 409,
    });

    const p2 = await northside().clinician.registerPatient({
      payload: { displayName: "Lee", birthDate: "1990-01-01" },
    });
    const { code: code2 } = await northside().clinician.issueLinkCode({ params: { subject: p2.subject } });
    await expect(anon.public.link({ payload: { code: code2, patientKey: key } })).rejects.toMatchObject({
      status: 409,
    });
  });

  it("expires codes", async () => {
    const p = await harbor().clinician.registerPatient({ payload: { displayName: "Kim", birthDate: "1990-01-01" } });
    const { code } = await harbor().clinician.issueLinkCode({ params: { subject: p.subject } });
    t.clock.advance(16 * 60 * 1000);
    await expect(t.client().public.link({ payload: { code, patientKey: newPatientKey() } })).rejects.toBeInstanceOf(
      ApiError,
    );
  });
});

function errorDetail(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur; i++) {
    if (typeof cur === "object") {
      if ("message" in cur && typeof cur.message === "string") parts.push(cur.message);
      if ("reason" in cur && cur.reason) cur = cur.reason;
      else if ("cause" in cur && cur.cause) cur = cur.cause;
      else break;
    } else break;
  }
  return parts.join(" | ");
}

describe("persistence invariants", () => {
  it("the database refuses to change signed records, the audit log or the feed", async () => {
    await sharedPatient();
    const cases: readonly [string, string][] = [
      ["record_versions", "org-harbor"],
      ["audit_events", "org-northside"],
      ["feed_entries", "org-harbor"],
      ["disclosures", "org-northside"],
    ];
    for (const [table, orgId] of cases) {
      const updateErr = await t.node
        .runEffect(
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            sql.withTransaction(
              Effect.gen(function* () {
                yield* setOrgContext(orgId);
                yield* sql.unsafe(`UPDATE ${table} SET organization_id = organization_id`).unprepared;
              }),
            ),
          ),
        )
        .catch((e) => e);
      expect(errorDetail(updateErr)).toMatch(/append-only/);
      const deleteErr = await t.node
        .runEffect(
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            sql.withTransaction(
              Effect.gen(function* () {
                yield* setOrgContext(orgId);
                yield* sql.unsafe(`DELETE FROM ${table}`).unprepared;
              }),
            ),
          ),
        )
        .catch((e) => e);
      expect(errorDetail(deleteErr)).toMatch(/append-only/);
    }
  });

  it("parses bodies and responses as strict I-JSON", async () => {
    const post = (body: string | Uint8Array) =>
      t.fetch(`${t.url}/v1/patients`, {
        method: "POST",
        headers: { authorization: "Bearer dev-okafor", "content-type": "application/json" },
        body,
      });
    // JSON.parse would keep the last "displayName" and register "Mallory".
    const dup = await post('{"displayName":"Alice","displayName":"Mallory","birthDate":"1990-01-01"}');
    expect(dup.status).toBe(400);
    const issue = async (res: Response) => ((await res.json()) as { details: { code: string }[] }).details[0]?.code;
    expect(await issue(dup)).toBe("duplicate-key");
    const badUtf8 = await post(new Uint8Array([...new TextEncoder().encode('{"displayName":"'), 0xff, 0x22, 0x7d]));
    expect(await issue(badUtf8)).toBe("invalid-utf8");
    expect((await harbor().clinician.listPatients()).patients.map((p) => p.displayName)).not.toContain("Mallory");

    const forged = createClient({
      baseUrl: t.url,
      fetch: async () => new Response('{"ok":true,"ok":true}', { status: 200 }),
    });
    await expect(forged.public.health()).rejects.toMatchObject({ status: 502, code: "invalid_response" });
    // Invalid UTF-8 must reach the parser as bytes, not as U+FFFD after decoding.
    const mangled = createClient({
      baseUrl: t.url,
      fetch: async () =>
        new Response(new Uint8Array([0x7b, 0x22, 0x6f, 0x6b, 0xff, 0x22, 0x3a, 0x31, 0x7d]), { status: 200 }),
    });
    await expect(mangled.public.health()).rejects.toMatchObject({ status: 502, code: "invalid_response" });
    // A proxy's HTML error page is not the node refusing: never a 4xx the wallet would treat as final.
    const proxy = createClient({
      baseUrl: t.url,
      fetch: async () => new Response("<html>Too Many Requests</html>", { status: 429 }),
    });
    await expect(proxy.public.health()).rejects.toMatchObject({ status: 502, code: "invalid_response" });
  });

  it("rejects requests that don't match the contract", async () => {
    const res = await t.fetch(`${t.url}/v1/patients`, {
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
    const nurseChart = await nurse().clinician.chart({ params: { subject: b.subject } });
    expect(nurseChart.received).toEqual([]);
    const brandtChart = await northside().clinician.chart({ params: { subject: b.subject } });
    expect(brandtChart.received.map((r) => r.versionId).sort()).toEqual(
      [versions["Latex allergy"], versions["Peanut allergy"]].sort(),
    );
    const log = await auditLog("org-northside");
    expect(log.filter((e) => e.type === "chart-viewed").map((e) => e.actor.id)).toEqual(["clin-moreau", "clin-brandt"]);
  });

  it("ignores a manifest older than the one applied", async () => {
    const { wallet, b, device } = await sharedPatient();
    const seed = await walletSeed(wallet, "org-northside");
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
        seed,
      );
    const current = manifest([], "2026-06-01T10:00:00.000Z");
    await device.device.putManifest({ payload: { manifest: current } });
    // Re-sending the current manifest is a no-op; an older one is refused, not silently "accepted".
    await device.device.putManifest({ payload: { manifest: current } });
    await expect(
      device.device.putManifest({ payload: { manifest: manifest(["medications"], "2026-06-01T09:30:00.000Z") } }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await northside().clinician.chart({ params: { subject: b.subject } })).manifest?.categories).toEqual([]);
  });

  it("only accepts requested categories from the manifest, and grants that don't widen the request", async () => {
    const { wallet, b } = await sharedPatient();
    await expect(
      northside().clinician.createAccessRequest({
        params: { subject: b.subject },
        payload: {
          categories: ["imaging"],
          sensitivityScopes: [],
          purpose: { code: "other", text: "x" },
          requestedDurationDays: 7,
        },
      }),
    ).rejects.toMatchObject({ status: 422 });
    const r = await northside().clinician.createAccessRequest({
      params: { subject: b.subject },
      payload: {
        categories: ["medications"],
        sensitivityScopes: [],
        purpose: { code: "other", text: "x" },
        requestedDurationDays: 7,
      },
    });
    await wallet.sync();
    await expect(
      wallet.approve(r.id, { categories: ["medications"], includeSensitive: [], durationDays: 90 }),
    ).rejects.toThrow(/7 days/);
    // A modified app that skips its own check is refused by the node.
    const conn = wallet.connections().find((c) => c.organizationId === "org-northside");
    const device = t.client(conn?.deviceToken);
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
      await walletSeed(wallet, "org-northside"),
    );
    await expect(device.device.submitGrant({ payload: { grant: widened } })).rejects.toMatchObject({ status: 422 });
  });

  it("judges each record with every verified label the batch carries for it", async () => {
    const { wallet, grantId, device, versions } = await sharedPatient();
    const records = wallet.records();
    const latex = records.find((r) => r.version.header.body.versionId === versions["Latex allergy"]);
    const peanut = records.find((r) => r.version.header.body.versionId === versions["Peanut allergy"]);
    const h = peanut?.version.header.body;
    const label = await signAsOrg("org-harbor", {
      type: "label-assertion" as const,
      organizationId: OrganizationId.make("org-harbor"),
      recordId: h?.recordId as never,
      versionId: h?.versionId as never,
      labels: ["mental-health" as const],
      issuedAt: t.clock.now().toISOString(),
    });
    const harborConn = wallet.connections().find((c) => c.organizationId === "org-harbor");
    // The assertion about the peanut record rides on the latex bundle.
    const res = await device.device.deliver({
      payload: {
        grantId,
        proofs: [
          {
            sourceLink: harborConn?.linkStatement as never,
            binding: wallet.snapshot.bindings[bindingKey("org-harbor", "org-northside")] as never,
          },
        ],
        bundles: [
          { version: latex?.version as never, proofIndex: 0, labelAssertions: [label] },
          { version: peanut?.version as never, proofIndex: 0 },
        ],
      },
    });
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
    const peanut = wallet.records().find((r) => r.version.header.body.versionId === versions["Peanut allergy"]);
    const h = peanut?.version.header.body;
    const assertion = (label: "hiv-sti" | "mental-health") =>
      signAsOrg("org-harbor", {
        type: "label-assertion" as const,
        organizationId: OrganizationId.make("org-harbor"),
        recordId: h?.recordId as never,
        versionId: h?.versionId as never,
        labels: [label],
        issuedAt: t.clock.now().toISOString(),
      });
    const covered = await assertion("hiv-sti");
    const uncovered = await assertion("mental-health");
    // A decoy first signature copied from the other assertion; the real one comes second.
    const disguised = {
      ...uncovered,
      signatures: [covered.signatures[0], ...uncovered.signatures],
    } as typeof uncovered;
    const harborConn = wallet.connections().find((c) => c.organizationId === "org-harbor");
    const res = await device.device.deliver({
      payload: {
        grantId,
        proofs: [
          {
            sourceLink: harborConn?.linkStatement as never,
            binding: wallet.snapshot.bindings[bindingKey("org-harbor", "org-northside")] as never,
          },
        ],
        bundles: [
          {
            version: peanut?.version as never,
            proofIndex: 0,
            labelAssertions: [disguised, covered],
          },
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
    const res = await device.device.submitGrant({ payload: { grant: stored?.grant as never } });
    expect(res.appliedAt).toBe(stored?.appliedAt);
  });
});

describe("patient app resilience", () => {
  it("retries an approval made offline, and revokes at an online clinic while another is down", async () => {
    let down = (_token: string | undefined) => false;
    const flaky: typeof fetch = async (input, init) => {
      const auth = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "");
      if (down(auth)) throw new TypeError("network unreachable");
      return t.fetch(input, init);
    };
    const wallet = await openMemoryWallet({ now: () => t.clock.now(), fetch: flaky });
    const a = await harbor().clinician.registerPatient({ payload: { displayName: "Ana", birthDate: "1980-01-01" } });
    await wallet.link(t.url, (await harbor().clinician.issueLinkCode({ params: { subject: a.subject } })).code);
    const d = await harbor().clinician.createDraft({
      params: { subject: a.subject },
      payload: {
        clientDraftId: globalThis.crypto.randomUUID(),
        category: "allergies",
        labels: [],
        content: { title: "Latex" },
      },
    });
    await harbor().clinician.signOffDraft({ params: { draftId: d.id }, payload: { expectedRevision: d.revision } });
    const b = await northside().clinician.registerPatient({ payload: { displayName: "Ana", birthDate: "1980-01-01" } });
    await wallet.link(t.url, (await northside().clinician.issueLinkCode({ params: { subject: b.subject } })).code);
    const r = await northside().clinician.createAccessRequest({
      params: { subject: b.subject },
      payload: {
        categories: ["allergies"],
        sensitivityScopes: [],
        purpose: { code: "other", text: "x" },
        requestedDurationDays: 7,
      },
    });
    await wallet.sync();

    down = () => true;
    const grantId = await wallet.approve(r.id, wallet.defaultChoices(r.id));
    expect(wallet.grants()[0]?.status).toBe("pending");
    expect(wallet.snapshot.requests[r.id]?.state).toBe("approved");

    down = () => false;
    await wallet.sync();
    expect(wallet.grants()[0]?.status).toBe("active");
    expect((await northside().clinician.chart({ params: { subject: b.subject } })).received).toHaveLength(1);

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
      return t.fetch(input, init);
    };
    const { b } = await sharedPatient();
    const wallet = await openMemoryWallet({ now: () => t.clock.now(), fetch: flaky });
    const p = await northside().clinician.registerPatient({ payload: { displayName: "Bo", birthDate: "1990-01-01" } });
    await wallet.link(t.url, (await northside().clinician.issueLinkCode({ params: { subject: p.subject } })).code);
    const ask = () =>
      northside().clinician.createAccessRequest({
        params: { subject: p.subject },
        payload: {
          categories: [],
          sensitivityScopes: [],
          purpose: { code: "other", text: "x" },
          requestedDurationDays: 1,
        },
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
      (await northside().clinician.chart({ params: { subject: p.subject } })).requests.find((r) => r.id === r1.id)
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
  it("deduplicates concurrent draft creates and refuses stale edits, sign-off and resurrection", async () => {
    const api = northside().clinician;
    const { subject } = await api.registerPatient({ payload: { displayName: "Draft test", birthDate: "1980-01-01" } });
    const fields = {
      category: "conditions",
      labels: [],
      content: { title: "Reviewed", clinicalStatus: "active" },
    } as const;
    const create = () => api.createDraft({ params: { subject }, payload: { ...fields, clientDraftId: "one-note" } });
    const [first, retry] = await Promise.all([create(), create()]);
    expect(retry).toEqual(first);
    const params = { draftId: first.id };
    const update = (title: string) =>
      nurse().clinician.updateDraft({
        params,
        payload: {
          ...fields,
          expectedRevision: first.revision,
          content: { ...fields.content, title },
        },
      });
    const changed = await update("New text");
    expect(changed.updatedAt).toBe(first.updatedAt); // same clock tick
    expect(changed.revision).not.toBe(first.revision);
    expect(await update("New text")).toEqual(changed);
    await expect(update("Stale edit")).rejects.toMatchObject({ status: 409 });
    await expect(create()).rejects.toMatchObject({ status: 409 });
    await expect(api.signOffDraft({ params, payload: { expectedRevision: first.revision } })).rejects.toMatchObject({
      status: 409,
    });
    const chart = await api.chart({ params: { subject } });
    expect(chart.records).toHaveLength(0);
    expect(chart.drafts).toEqual([changed]);
    const signed = await api.signOffDraft({ params, payload: { expectedRevision: changed.revision } });
    expect(signed.content).toEqual(changed.content);
    expect(signed.header.body.recordId).toBe(first.id);
    await expect(create()).rejects.toMatchObject({ status: 409 });
    expect((await api.chart({ params: { subject } })).drafts).toHaveLength(0);
    // Another author can independently use the same client key.
    const other = await nurse().clinician.createDraft({
      params: { subject },
      payload: { ...fields, clientDraftId: "one-note" },
    });
    expect(other.id).not.toBe(first.id);
  });

  it("reads, sign-offs and a revocation running together all complete", async () => {
    const { wallet, a, b, versions, grantId } = await sharedPatient();
    const draft = await harbor().clinician.createDraft({
      params: { subject: a.subject },
      payload: {
        clientDraftId: globalThis.crypto.randomUUID(),
        category: "vitals",
        labels: [],
        content: { title: "BP 120/80" },
      },
    });
    const results = await Promise.allSettled([
      ...Array.from({ length: 4 }, () =>
        northside().clinician.openReceived({ params: { versionId: versions["Latex allergy"] as VersionId } }),
      ),
      ...Array.from({ length: 3 }, () => northside().clinician.chart({ params: { subject: b.subject } })),
      harbor().clinician.signOffDraft({ params: { draftId: draft.id }, payload: { expectedRevision: draft.revision } }),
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
    expect((await nurse().clinician.chart({ params: { subject: b.subject } })).grants).toEqual([]);
    expect((await northside().clinician.chart({ params: { subject: b.subject } })).grants).toHaveLength(1);
  });

  it("keeps labels that arrive with a redelivery, and re-evaluates access", async () => {
    const { wallet, grantId, device, versions, b } = await sharedPatient();
    const latex = wallet.records().find((r) => r.version.header.body.versionId === versions["Latex allergy"]);
    const h = latex?.version.header.body;
    const label = await signAsOrg("org-harbor", {
      type: "label-assertion" as const,
      organizationId: OrganizationId.make("org-harbor"),
      recordId: h?.recordId as never,
      versionId: h?.versionId as never,
      labels: ["mental-health" as const],
      issuedAt: t.clock.now().toISOString(),
    });
    const harborConn = wallet.connections().find((c) => c.organizationId === "org-harbor");
    const res = await device.device.deliver({
      payload: {
        grantId,
        proofs: [
          {
            sourceLink: harborConn?.linkStatement as never,
            binding: wallet.snapshot.bindings[bindingKey("org-harbor", "org-northside")] as never,
          },
        ],
        bundles: [
          {
            version: latex?.version as never,
            proofIndex: 0,
            labelAssertions: [label],
          },
        ],
      },
    });
    // The grant doesn't include mental-health: refused, and the held copy no longer qualifies either.
    expect(res.rejected[0]?.reasons).toEqual(["sensitivity-not-granted"]);
    const chart = await northside().clinician.chart({ params: { subject: b.subject } });
    expect(chart.received.map((r) => r.versionId)).toEqual([versions["Peanut allergy"]]);
    // The unread copy was deleted, but the label outlives it: replaying the record without it fails.
    const replay = await device.device.deliver({
      payload: {
        grantId,
        proofs: [
          {
            sourceLink: harborConn?.linkStatement as never,
            binding: wallet.snapshot.bindings[bindingKey("org-harbor", "org-northside")] as never,
          },
        ],
        bundles: [
          {
            version: latex?.version as never,
            proofIndex: 0,
          },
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
    const d = await harbor().clinician.createDraft({
      params: { subject: a.subject },
      payload: {
        clientDraftId: globalThis.crypto.randomUUID(),
        category: "allergies",
        labels: [],
        content: { title: "Bee sting allergy" },
      },
    });
    await harbor().clinician.signOffDraft({ params: { draftId: d.id }, payload: { expectedRevision: d.revision } });
    await wallet.sync();
    const chart = await northside().clinician.chart({ params: { subject: b.subject } });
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
    const types = (await auditLog("org-northside")).map((e) => e.type);
    const expired = types.indexOf("grant-expired");
    expect(expired).toBeGreaterThan(-1);
    expect(types.indexOf("record-deleted")).toBeGreaterThan(expired);
    expect(types.lastIndexOf("grant-applied")).toBeGreaterThan(types.indexOf("record-deleted"));
  });

  it("reports what expiry sealed or deleted when a revocation finds the grant overdue", async () => {
    const { wallet, grantId, versions } = await sharedPatient({ durationDays: 1 });
    await northside().clinician.openReceived({ params: { versionId: versions["Latex allergy"] as VersionId } });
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
    const chart = await northside().clinician.chart({ params: { subject: b.subject } });
    expect(chart.grants.find((g) => g.id === replacement)?.deliveredCount).toBe(2);
  });

  it("refuses malformed patient keys, audits link codes and bounds request bodies", async () => {
    const p = await harbor().clinician.registerPatient({ payload: { displayName: "Kai", birthDate: "1990-01-01" } });
    const { code } = await harbor().clinician.issueLinkCode({ params: { subject: p.subject } });
    // An Ed25519-sized key, and an ML-DSA-87-sized string that is not canonical base64url.
    for (const patientKey of [`01${"00".repeat(31)}`, `${"A".repeat(3455)}+`]) {
      const res = await t.fetch(`${t.url}/v1/links`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, patientKey }),
      });
      expect(res.status).toBe(400);
    }
    const log = await auditLog("org-harbor");
    expect(log.find((e) => e.type === "link-code-issued")?.actor.id).toBe("clin-okafor");
    const res = await t.fetch(`${t.url}/v1/patients`, {
      method: "POST",
      headers: { authorization: "Bearer dev-okafor", "content-type": "application/json" },
      body: JSON.stringify({ displayName: "x".repeat(300_000), birthDate: "1990-01-01" }),
    });
    expect(res.status).toBe(413);
  });
});

describe("HTTP API contract invariants", () => {
  it("rejects excess properties on requests and responses, and out-of-range RFC 3339 offsets", async () => {
    const extra = await t.fetch(`${t.url}/v1/patients`, {
      method: "POST",
      headers: { authorization: "Bearer dev-okafor", "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Nora", birthDate: "1990-01-01", unexpected: true }),
    });
    expect(extra.status).toBe(400);

    const leaky = createClient({
      baseUrl: t.url,
      fetch: async () => new Response(JSON.stringify({ ok: true, extra: 1 }), { status: 200 }),
    });
    await expect(leaky.public.health()).rejects.toMatchObject({ status: 502, code: "invalid_response" });

    // A tagged 401 with an undeclared field is also rejected as 502, never a final 401.
    const leakyErr = createClient({
      baseUrl: t.url,
      fetch: async () =>
        new Response(JSON.stringify({ _tag: "Unauthorized", code: "unauthorized", message: "nope", extra: true }), {
          status: 401,
        }),
    });
    await expect(leakyErr.clinician.me()).rejects.toMatchObject({ status: 502, code: "invalid_response" });

    // Client requests do not inject trace headers and pass CORS preflight with the exact headers sent.
    const sentHeaders: string[] = [];
    const spying = createClient({
      baseUrl: t.url,
      token: "dev-okafor",
      fetch: async (input, init) => {
        const req = new Request(input, init);
        for (const [k] of req.headers) sentHeaders.push(k.toLowerCase());
        return t.fetch(req);
      },
    });
    await spying.clinician.registerPatient({ payload: { displayName: "Cors Check", birthDate: "1990-01-01" } });
    expect(sentHeaders).not.toContain("b3");
    expect(sentHeaders).not.toContain("traceparent");
    const preflight = await t.fetch(`${t.url}/v1/patients`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:8081",
        "access-control-request-method": "POST",
        "access-control-request-headers": sentHeaders.join(", "),
      },
    });
    expect(preflight.status).toBe(204);
    const allowed = (preflight.headers.get("access-control-allow-headers") ?? "")
      .toLowerCase()
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const h of sentHeaders) expect(allowed).toContain(h);

    // Widened runtime options (including callable requests) cannot put the Promise client into response-only mode.
    const rawAttempt = await (t.client().public.health as (r?: unknown) => Promise<unknown>)({
      responseMode: "response-only",
    });
    expect(rawAttempt).toEqual({ ok: true });
    const callableReq = Object.assign(() => {}, { query: { after: 0 }, responseMode: "response-only" });

    // Non-JSON Content-Type on a payload endpoint returns a tagged 415 contract error, not plain text.
    const badMedia = await t.fetch(`${t.url}/v1/patients`, {
      method: "POST",
      headers: { authorization: "Bearer dev-okafor", "content-type": "text/plain" },
      body: JSON.stringify({ displayName: "Nora", birthDate: "1990-01-01" }),
    });
    expect(badMedia.status).toBe(415);
    expect(await badMedia.json()).toMatchObject({
      _tag: "UnsupportedMediaType",
      code: "unsupported_media_type",
    });

    // Unknown routes return the contract's structured 404 body.
    const missing = await t.fetch(`${t.url}/v1/does-not-exist`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ _tag: "NotFound", code: "not_found" });

    // Out-of-range ISO date-time offset (+16:00) is rejected as 400 at the HTTP boundary.
    const { wallet, b } = await sharedPatient();
    const northsideConn = wallet.connections().find((c) => c.organizationId === "org-northside");
    const badOffset = await t.fetch(`${t.url}/v1/manifest`, {
      method: "PUT",
      headers: { authorization: `Bearer ${northsideConn?.deviceToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        manifest: {
          body: {
            type: "discovery-manifest",
            organizationId: "org-northside",
            patientRef: b.subject,
            taxonomyVersion: "1.0.0",
            categories: [],
            issuedAt: "2026-06-01T09:00:00+16:00",
          },
          signatures: [],
        },
      }),
    });
    expect(badOffset.status).toBe(400);

    // Inherited/getter request fields are read once and forwarded; callables still return decoded data.
    const seenUrls: string[] = [];
    const deviceClient = createClient({
      baseUrl: t.url,
      token: northsideConn?.deviceToken ?? undefined,
      fetch: (input, init) => {
        const req = new Request(input, init);
        seenUrls.push(req.url);
        return t.fetch(req);
      },
    });
    let getterReads = 0;
    class FeedRequest {
      get query() {
        getterReads++;
        return { after: 7 };
      }
    }
    const inheritedFeed = await deviceClient.device.feed(new FeedRequest());
    expect(Array.isArray(inheritedFeed.entries)).toBe(true);
    expect(getterReads).toBe(1);
    expect(seenUrls[0]).toContain("after=7");
    const callableFeed = await deviceClient.device.feed(callableReq);
    expect(Array.isArray(callableFeed.entries)).toBe(true);

    // Invalid feed `after` cursors (negative, fractional, scientific, rounding-to-safe-int, overflow) return 400.
    for (const after of ["-1", "1.5", "1e100", "9007199254740991.1", "-1e-1000", "9007199254740992", "01"]) {
      const badAfter = await t.fetch(`${t.url}/v1/feed?after=${encodeURIComponent(after)}`, {
        headers: { authorization: `Bearer ${northsideConn?.deviceToken}` },
      });
      expect(badAfter.status).toBe(400);
    }
  });

  it("allows >256 KiB payloads on /v1/deliveries and gates /v1/dev/clinicians and CORS", async () => {
    const { wallet, a, grantId } = await sharedPatient();
    const northsideConn = wallet.connections().find((c) => c.organizationId === "org-northside");
    // Endpoints without a declared payload schema still enforce the 256 KiB body limit.
    const bigLinkCode = await t.fetch(`${t.url}/v1/patients/${a.subject}/link-codes`, {
      method: "POST",
      headers: { authorization: "Bearer dev-okafor", "content-type": "application/json" },
      body: "x".repeat(300_000),
    });
    expect(bigLinkCode.status).toBe(413);
    // >256 KiB payload on /v1/deliveries passes the 32 MiB body-size gate (and fails schema, not 413).
    const bigDelivery = await t.fetch(`${t.url}/v1/deliveries`, {
      method: "POST",
      headers: { authorization: `Bearer ${northsideConn?.deviceToken}`, "content-type": "application/json" },
      body: JSON.stringify({ grantId, bundles: ["x".repeat(300_000)] }),
    });
    expect(bigDelivery.status).toBe(400);

    // Seeded dev node exposes /v1/dev/clinicians; non-dev node answers 404 and denies unconfigured CORS origins.
    expect((await t.client().public.devClinicians()).clinicians.length).toBeGreaterThan(0);
    const prod = await startTestNode(undefined, {
      nodeId: "node-prod",
      seed: false,
      orgSignerLayer: OrgSignerMemoryLive({ allowInMemory: true }),
      app: { dev: false, corsOrigin: [] },
    });
    try {
      const devRes = await prod.fetch("http://node.prod/v1/dev/clinicians");
      expect(devRes.status).toBe(404);
      const corsRes = await prod.fetch("http://node.prod/v1/health", { headers: { origin: "https://evil.example" } });
      expect(corsRes.status).toBe(200);
      expect(corsRes.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      await prod.close();
    }
  });
});
