import { brotliDecompressSync, gunzipSync, gzipSync, inflateSync, zstdDecompressSync } from "node:zlib";
import { OrganizationId } from "@glanis/domain";
import { makeMemoryWalletBackend, PatientWallet } from "@glanis/patient-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAudit } from "../repos/audit";
import { revokeDeviceToken } from "../repos/patients";
import { orgRead, orgTransaction } from "../services/context";
import { rotateOrganizationKey } from "../services/org-keys";
import { openMemoryWallet, startTestNode, type TestNode } from "./testing";

let t: TestNode;
beforeEach(async () => {
  t = await startTestNode();
});
afterEach(() => t.close());

const harbor = () => t.clinician("dev-okafor");
const northside = () => t.clinician("dev-brandt");
const northsideAdmin = () => t.clinician("dev-admin");

async function linkedPatient() {
  const p = await harbor().clinician.registerPatient({
    payload: { displayName: "Nora Lin", birthDate: "1990-07-15" },
  });
  const backend = makeMemoryWalletBackend({ crypto: t.node.crypto });
  const wallet = await PatientWallet.open(backend, {
    crypto: t.node.crypto,
    now: () => t.clock.now(),
    fetch: t.fetch,
  });
  const { code } = await harbor().clinician.issueLinkCode({ params: { subject: p.subject } });
  const conn = await wallet.link(t.url, code);
  return { p, wallet, backend, conn };
}

describe("patient <-> server data transfer optimizations", () => {
  it("deduplicates shared provenance proofs in /v1/deliveries and rejects out-of-range proofIndex", async () => {
    const pA = await harbor().clinician.registerPatient({
      payload: { displayName: "Nora Lin", birthDate: "1990-07-15" },
    });
    const capturedPayloads: { proofs: unknown[]; bundles: unknown[] }[] = [];
    const wallet = await openMemoryWallet({
      now: () => t.clock.now(),
      fetch: async (input, init) => {
        const req = new Request(input, init);
        if (req.method === "POST" && new URL(req.url).pathname.endsWith("/deliveries")) {
          const raw = new Uint8Array(await req.clone().arrayBuffer());
          const enc = req.headers.get("content-encoding");
          const plain = enc === "gzip" ? gunzipSync(raw) : raw;
          capturedPayloads.push(JSON.parse(new TextDecoder().decode(plain)));
        }
        return t.fetch(req);
      },
    });
    const { code: codeA } = await harbor().clinician.issueLinkCode({ params: { subject: pA.subject } });
    await wallet.link(t.url, codeA);

    for (let i = 0; i < 4; i++) {
      const d = await harbor().clinician.createDraft({
        params: { subject: pA.subject },
        payload: {
          clientDraftId: globalThis.crypto.randomUUID(),
          category: "allergies",
          labels: [],
          content: { title: `Allergy #${i + 1}` },
        },
      });
      await harbor().clinician.signOffDraft({ params: { draftId: d.id }, payload: { expectedRevision: d.revision } });
    }
    await wallet.sync();

    const pB = await northside().clinician.registerPatient({
      payload: { displayName: "Nora Lin", birthDate: "1990-07-15" },
    });
    const { code: codeB } = await northside().clinician.issueLinkCode({ params: { subject: pB.subject } });
    const northsideConn = await wallet.link(t.url, codeB);

    const grantId = await wallet.share(
      "org-northside",
      { categories: ["allergies"], includeSensitive: [], durationDays: 14 },
      { code: "continuity-of-care", text: "Transfer" },
    );
    expect(capturedPayloads).toHaveLength(1);
    expect(capturedPayloads[0]?.proofs).toHaveLength(1);
    expect(capturedPayloads[0]?.bundles).toHaveLength(4);
    const chart = await northside().clinician.chart({ params: { subject: pB.subject } });
    expect(chart.received).toHaveLength(4);

    // Out-of-range proofIndex is rejected cleanly with 422 Invalid.
    const firstRec = wallet.records()[0];
    expect(firstRec).toBeDefined();
    const bad = await t.fetch(`${t.url}/v1/deliveries`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${northsideConn.deviceToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        grantId,
        proofs: [],
        bundles: [{ version: firstRec?.version, proofIndex: 0 }],
      }),
    });
    expect(bad.status).toBe(422);
    await wallet.close();
  });

  it("compresses cookie-less responses (zstd, br, gzip, deflate) and never compresses cookie requests", async () => {
    const { conn, wallet } = await linkedPatient();
    // Uncompressed baseline
    const plainRes = await t.fetch(`${t.url}/v1/feed?after=0`, {
      headers: { authorization: `Bearer ${conn.deviceToken}` },
    });
    expect(plainRes.status).toBe(200);
    expect(plainRes.headers.get("content-encoding")).toBeNull();
    const plainBytes = new Uint8Array(await plainRes.arrayBuffer());

    for (const [enc, decompress] of [
      ["zstd", zstdDecompressSync],
      ["br", brotliDecompressSync],
      ["gzip", gunzipSync],
      ["deflate", inflateSync],
    ] as const) {
      const res = await t.fetch(`${t.url}/v1/feed?after=0`, {
        headers: {
          authorization: `Bearer ${conn.deviceToken}`,
          "accept-encoding": enc,
        },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBe(enc);
      expect(res.headers.get("vary")?.toLowerCase()).toContain("accept-encoding");
      const wire = new Uint8Array(await res.arrayBuffer());
      expect(wire.byteLength).toBeLessThan(plainBytes.byteLength);
      expect(JSON.parse(new TextDecoder().decode(decompress(wire)))).toHaveProperty("checkpoint");
    }

    // q=0 excludes an encoding
    const noEnc = await t.fetch(`${t.url}/v1/feed?after=0`, {
      headers: {
        authorization: `Bearer ${conn.deviceToken}`,
        "accept-encoding": "gzip;q=0, br;q=0, zstd;q=0, deflate;q=0",
      },
    });
    expect(noEnc.headers.get("content-encoding")).toBeNull();

    // Cookie-bearing requests are never compressed (BREACH defense).
    const withCookie = await t.fetch(`${t.url}/v1/feed?after=0`, {
      headers: {
        authorization: `Bearer ${conn.deviceToken}`,
        cookie: "glanis_session=dummy",
        "accept-encoding": "br, gzip",
      },
    });
    expect(withCookie.status).toBe(200);
    expect(withCookie.headers.get("content-encoding")).toBeNull();
    await wallet.close();
  });

  it("decompresses gzip request bodies and rejects decompression bombs, corrupt gzip, and unknown encodings", async () => {
    const { conn, wallet } = await linkedPatient();

    // Unsupported encoding -> 415
    const badEnc = await t.fetch(`${t.url}/v1/manifest`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${conn.deviceToken}`,
        "content-type": "application/json",
        "content-encoding": "lzma",
      },
      body: "{}",
    });
    expect(badEnc.status).toBe(415);

    // Corrupt gzip -> 400
    const corrupt = await t.fetch(`${t.url}/v1/manifest`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${conn.deviceToken}`,
        "content-type": "application/json",
        "content-encoding": "gzip",
      },
      body: new Uint8Array([0x1f, 0x8b, 0x00, 0xff, 0xde, 0xad]),
    });
    expect(corrupt.status).toBe(400);

    // Decompression bomb: ~400 B gzip expands to 512 KiB (> 256 KiB DEFAULT_BODY_LIMIT) -> 413
    const bomb = gzipSync(Buffer.alloc(512 * 1024, 0x20));
    expect(bomb.byteLength).toBeLessThan(2048);
    const bombRes = await t.fetch(`${t.url}/v1/manifest`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${conn.deviceToken}`,
        "content-type": "application/json",
        "content-encoding": "gzip",
      },
      body: bomb,
    });
    expect(bombRes.status).toBe(413);
    await wallet.close();
  });

  it("answers 304 on idle /v1/feed without mutating the audit log, breaks 304 on news, and enforces revocation", async () => {
    const { p, conn, wallet } = await linkedPatient();
    await wallet.sync();
    const cursor = wallet.snapshot.cursors["org-harbor"]?.cursor ?? 0;

    // First idle pull returns 200 with ETag.
    const first = await t.fetch(`${t.url}/v1/feed?after=${cursor}`, {
      headers: { authorization: `Bearer ${conn.deviceToken}` },
    });
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    const auditBefore = await t.node.runEffect(orgRead("org-harbor", listAudit("org-harbor")));

    // Conditional idle pull returns 304 with zero body bytes and zero new audit rows.
    const idle = await t.fetch(`${t.url}/v1/feed?after=${cursor}`, {
      headers: {
        authorization: `Bearer ${conn.deviceToken}`,
        "if-none-match": etag as string,
      },
    });
    expect(idle.status).toBe(304);
    expect((await idle.arrayBuffer()).byteLength).toBe(0);
    const auditAfter = await t.node.runEffect(orgRead("org-harbor", listAudit("org-harbor")));
    expect(auditAfter.length).toBe(auditBefore.length);

    // A new signed record immediately breaks 304 and returns 200 with the record.
    const d = await harbor().clinician.createDraft({
      params: { subject: p.subject },
      payload: {
        clientDraftId: globalThis.crypto.randomUUID(),
        category: "allergies",
        labels: [],
        content: { title: "Sulfa allergy" },
      },
    });
    await harbor().clinician.signOffDraft({ params: { draftId: d.id }, payload: { expectedRevision: d.revision } });
    const withNews = await t.fetch(`${t.url}/v1/feed?after=${cursor}`, {
      headers: {
        authorization: `Bearer ${conn.deviceToken}`,
        "if-none-match": etag as string,
      },
    });
    expect(withNews.status).toBe(200);
    const body = (await withNews.json()) as { entries: unknown[] };
    expect(body.entries.length).toBeGreaterThan(0);
    const etag2 = withNews.headers.get("etag") as string;
    expect(etag2).not.toBe(etag);

    // Revoking the device immediately rejects even a matching If-None-Match with 401.
    await t.node.runEffect(
      orgTransaction("org-harbor", revokeDeviceToken("org-harbor", p.subject, t.clock.now().toISOString())),
    );
    const revoked = await t.fetch(`${t.url}/v1/feed?after=${cursor + 100}`, {
      headers: {
        authorization: `Bearer ${conn.deviceToken}`,
        "if-none-match": etag2,
      },
    });
    expect(revoked.status).toBe(401);
    await wallet.close();
  });

  it("revalidates /organizations/:id/keys and patient scheduling via ETag / 304 and invalidates on change", async () => {
    const { wallet, backend } = await linkedPatient();
    await wallet.sync();
    expect(wallet.connections()[0]?.orgKeysEtag).toBeTruthy();

    // Closing and reopening the wallet revalidates /organizations/:id/keys with 304 on cold sync.
    await wallet.close();
    const keyStatuses: number[] = [];
    const reopened = await PatientWallet.open(backend, {
      crypto: t.node.crypto,
      now: () => t.clock.now(),
      fetch: async (input, init) => {
        const res = await t.fetch(input, init);
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/keys")) keyStatuses.push(res.status);
        return res;
      },
    });
    await reopened.sync();
    expect(keyStatuses).toEqual([304]);

    // Rotating the org key changes the ETag -> 200 OK with the rotated chain.
    await t.node.runEffect(rotateOrganizationKey(OrganizationId.make("org-harbor")));
    const rotated = await t.fetch(`${t.url}/v1/organizations/org-harbor/keys`, {
      headers: { "if-none-match": reopened.connections()[0]?.orgKeysEtag as string },
    });
    expect(rotated.status).toBe(200);
    await reopened.close();

    // Scheduling endpoints return ETag + 304 when unchanged, and 200 when an appointment type is added.
    const pB = await northside().clinician.registerPatient({
      payload: { displayName: "Sam Park", birthDate: "1985-03-20" },
    });
    const w2 = await openMemoryWallet({ now: () => t.clock.now(), fetch: t.fetch });
    const { code } = await northside().clinician.issueLinkCode({ params: { subject: pB.subject } });
    const cB = await w2.link(t.url, code);

    const ov1 = await t.fetch(`${t.url}/v1/patient-scheduling/overview`, {
      headers: { authorization: `Bearer ${cB.deviceToken}`, origin: "http://localhost:8081" },
    });
    expect(ov1.status).toBe(200);
    expect(ov1.headers.get("access-control-expose-headers")?.toLowerCase()).toContain("etag");
    const ovEtag = ov1.headers.get("etag") as string;
    expect(ovEtag).toBeTruthy();

    const ov2 = await t.fetch(`${t.url}/v1/patient-scheduling/overview`, {
      headers: {
        authorization: `Bearer ${cB.deviceToken}`,
        origin: "http://localhost:8081",
        "if-none-match": ovEtag,
      },
    });
    expect(ov2.status).toBe(304);
    expect(ov2.headers.get("access-control-expose-headers")?.toLowerCase()).toContain("etag");

    await northsideAdmin().scheduling.createAppointmentType({
      payload: {
        name: "Annual physical",
        durationMinutes: 45,
        patientBookable: true,
        active: true,
        noteTemplateId: null,
      },
    });
    const ov3 = await t.fetch(`${t.url}/v1/patient-scheduling/overview`, {
      headers: { authorization: `Bearer ${cB.deviceToken}`, "if-none-match": ovEtag },
    });
    expect(ov3.status).toBe(200);

    // Audited clinician chart reads never return 304.
    const chartRes = await t.fetch(`${t.url}/v1/patients/${pB.subject}/chart`, {
      headers: { authorization: "Bearer dev-brandt", "if-none-match": "*" },
    });
    expect(chartRes.status).toBe(200);
    expect(chartRes.headers.get("etag")).toBeNull();
    await w2.close();
  });

  it("serializes deliveries to the same recipient so overlapping grants do not double-upload", async () => {
    const pA = await harbor().clinician.registerPatient({
      payload: { displayName: "Eli Vance", birthDate: "1982-11-03" },
    });
    const pB = await northside().clinician.registerPatient({
      payload: { displayName: "Eli Vance", birthDate: "1982-11-03" },
    });
    let deliveryPosts = 0;
    const wallet = await openMemoryWallet({
      now: () => t.clock.now(),
      fetch: async (input, init) => {
        const req = new Request(input, init);
        if (req.method === "POST" && new URL(req.url).pathname.endsWith("/deliveries")) deliveryPosts++;
        return t.fetch(req);
      },
    });
    await wallet.link(t.url, (await harbor().clinician.issueLinkCode({ params: { subject: pA.subject } })).code);
    await wallet.link(t.url, (await northside().clinician.issueLinkCode({ params: { subject: pB.subject } })).code);

    // Two overlapping active grants at the same recipient covering allergies.
    await wallet.share(
      "org-northside",
      { categories: ["allergies"], includeSensitive: [], durationDays: 14 },
      { code: "continuity-of-care", text: "Grant 1" },
    );
    await wallet.share(
      "org-northside",
      { categories: ["allergies"], includeSensitive: [], durationDays: 14 },
      { code: "continuity-of-care", text: "Grant 2" },
    );
    deliveryPosts = 0;

    // Sign off one new allergy at Harbor and sync: only one /v1/deliveries upload should occur.
    const d = await harbor().clinician.createDraft({
      params: { subject: pA.subject },
      payload: {
        clientDraftId: globalThis.crypto.randomUUID(),
        category: "allergies",
        labels: [],
        content: { title: "Aspirin sensitivity" },
      },
    });
    await harbor().clinician.signOffDraft({ params: { draftId: d.id }, payload: { expectedRevision: d.revision } });
    await wallet.sync();
    expect(deliveryPosts).toBe(1);
    await wallet.close();
  });
});
