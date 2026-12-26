import {
  type Argon2idShape,
  type DeviceRevocation,
  OrganizationId,
  type PatientKeyRotation,
  type SigningSeed,
  type Subject,
  sign,
  utf8Encode,
  type VersionId,
  verifyLinkStatement,
} from "@glanis/domain";
import {
  exportBackupToBytes,
  makeMemoryWalletBackend,
  PatientWallet,
  restoreBackup,
  setupRecoveryCode,
} from "@glanis/patient-core";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAudit } from "../repos/audit";
import { orgRead } from "../services/context";
import { rotateOrganizationKey, verifyStoredIntegrity } from "../services/org-keys";
import { openMemoryWallet, runAdminPostgresSql, startTestNode, type TestNode, walletSeed } from "./testing";

/**
 * Device loss and authority transfer: re-link codes, patient key rotation, remote kill,
 * and the organization key directory the patient app follows.
 */

let t: TestNode;
beforeEach(async () => {
  t = await startTestNode();
});
afterEach(() => t.close());

const MINUTE_MS = 60_000;
const harbor = () => t.clinician("dev-okafor");
const northside = () => t.clinician("dev-brandt");
const harborId = OrganizationId.make("org-harbor");
const northsideId = OrganizationId.make("org-northside");
const auditLog = (orgId: string) => t.node.runEffect(orgRead(orgId, listAudit(orgId)));
const newWallet = () => openMemoryWallet({ now: () => t.clock.now(), fetch: t.fetch });
const conn = (wallet: PatientWallet, orgId: string) => {
  const c = wallet.connections().find((x) => x.organizationId === orgId);
  if (!c) throw new Error(`No connection to ${orgId}`);
  return c;
};

/** A patient linked to Harbor (records) and Northside (an active grant on allergies, delivered). */
async function sharedPatient() {
  const wallet = await newWallet();
  const a = await harbor().clinician.registerPatient({
    payload: { displayName: "Sam Ortiz", birthDate: "1975-02-01" },
  });
  await wallet.link(t.url, (await harbor().clinician.issueLinkCode({ params: { subject: a.subject } })).code);
  const versions: Record<string, VersionId> = {};
  for (const [category, title] of [
    ["allergies", "Latex allergy"],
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
  const grantId = await wallet.approve(r.id, { categories: ["allergies"], includeSensitive: [], durationDays: 30 });
  await wallet.sync();
  return { wallet, a, b, versions, grantId };
}

const relinkCode = async (subject: Subject) =>
  (await northside().clinician.issueRelinkCode({ params: { subject } })).code;

describe("re-link after device loss", () => {
  it("moves authority to a fresh key, retires the old one, and keeps accepted grants valid", async () => {
    const { wallet: lost, b, versions, grantId } = await sharedPatient();
    const before = conn(lost, "org-northside");
    expect(before.linkGeneration).toBe(1);
    const oldDevice = t.client(before.deviceToken);
    await oldDevice.device.feed({ query: {} });

    // A new phone with nothing on it: the clinician proofs the patient in person and issues a re-link code.
    const phone = await newWallet();
    const code = await relinkCode(b.subject);
    const ticket = await phone.redeemRelinkCode(t.url, code);
    expect(ticket).toMatchObject({ subject: b.subject, linkGeneration: 1, oldKeyId: before.keyId });
    expect(ticket.organization.id).toBe("org-northside");

    const after = await phone.relink(t.url, code);
    expect(after.linkGeneration).toBe(2);
    expect(after.keyId).not.toBe(before.keyId);
    expect(after.subject).toBe(b.subject);
    expect(
      verifyLinkStatement(t.node.crypto, after.linkStatement, before.organizationKey, {
        organizationId: northsideId,
        subject: b.subject,
      }),
    ).toBe(true);
    expect(after.linkStatement.body.patientKey).toBe(after.publicKey);

    // The lost device is cut off at once; the new one works.
    await expect(oldDevice.device.feed({ query: {} })).rejects.toMatchObject({ status: 401 });
    await t.client(after.deviceToken).device.feed({ query: {} });

    // A code works once.
    await expect(phone.relink(t.url, code)).rejects.toMatchObject({ status: 404 });

    // The grant accepted under K_O still stands, AND the fresh phone (with no backup) reconciled it
    // from POST /relinks so it can inspect and revoke or replace it under K'_O.
    expect(phone.grants().find((g) => g.grant.body.id === grantId)?.status).toBe("active");
    const chart = await northside().clinician.chart({ params: { subject: b.subject } });
    expect(chart.grants.find((g) => g.id === grantId)?.status).toBe("active");
    const received = await northside().clinician.openReceived({
      params: { versionId: versions["Latex allergy"] as VersionId },
    });
    expect(received.version.header.body.versionId).toBe(versions["Latex allergy"]);

    // The audit chain records the rotation, and every stored signature still verifies.
    const log = await auditLog("org-northside");
    expect(log.map((e) => e.type)).toEqual(expect.arrayContaining(["relink-code-issued", "patient-key-rotated"]));
    const report = await t.node.runEffect(verifyStoredIntegrity(northsideId, b.subject));
    expect(report).toMatchObject({
      auditChainBreakIndex: -1,
      invalidLinkStatement: false,
      invalidKeyHistory: [],
      invalidGrants: [],
      invalidRevocations: [],
      invalidReceivedVersions: [],
    });

    // The retired key is on record and is never accepted again, here or at another organization.
    const history = await t.node.runEffect(
      orgRead(
        "org-northside",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) =>
            sql<{ link_generation: number; patient_key_id: string; rotation_signatures: unknown[] }>`
            SELECT link_generation, patient_key_id, rotation_signatures FROM patient_key_history`,
        ),
      ),
    );
    expect(history).toEqual([
      { link_generation: 1, patient_key_id: before.keyId, rotation_signatures: [expect.anything()] },
    ]);
    const other = await harbor().clinician.registerPatient({ payload: { displayName: "X", birthDate: "1990-01-01" } });
    const linkCode = (await harbor().clinician.issueLinkCode({ params: { subject: other.subject } })).code;
    await expect(
      t.client().public.link({ payload: { code: linkCode, patientKey: before.publicKey } }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("revokes a grant accepted under the retired key with the new key, and keeps delivering", async () => {
    const { wallet: lost, b, grantId } = await sharedPatient();
    const phone = await newWallet();
    // The new phone restores the old Harbor and Northside keys from a backup (as retired keys).
    for (const seed of await Effect.runPromise(lost.internals.services.vault.exportSeeds)) {
      await Effect.runPromise(phone.internals.services.vault.importSeed(seed));
    }
    await phone.relink(t.url, await relinkCode(b.subject));
    const rotated = conn(phone, "org-northside");
    // The old key signed the rotation too, as evidence: two signatures, both verified by the node.
    const history = await t.node.runEffect(
      orgRead(
        "org-northside",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) =>
            sql<{ rotation_signatures: { keyId: string }[] }>`SELECT rotation_signatures FROM patient_key_history`,
        ),
      ),
    );
    expect(history[0]?.rotation_signatures.map((s) => s.keyId).sort()).toEqual(
      [conn(lost, "org-northside").keyId, rotated.keyId].sort(),
    );

    // The new device signs a revocation of the earlier grant with K'_O; the node accepts it.
    const res = await t.client(rotated.deviceToken).device.submitRevocation({
      payload: {
        revocation: sign(
          t.node.crypto,
          { type: "revocation", grantId, patientRef: b.subject, issuedAt: t.clock.now().toISOString() },
          (await walletSeed(phone, "org-northside")) as SigningSeed,
        ),
      },
    });
    expect(res.appliedAt).toBeTruthy();
    const report = await t.node.runEffect(verifyStoredIntegrity(northsideId, b.subject));
    expect(report.invalidRevocations).toEqual([]);
    expect(report.invalidKeyHistory).toEqual([]);

    // Rotating a second time (gen 2 -> gen 3) keeps the gen-2 revocation and full key history valid.
    await phone.relink(t.url, await relinkCode(b.subject));
    const afterSecond = await t.node.runEffect(verifyStoredIntegrity(northsideId, b.subject));
    expect(afterSecond).toMatchObject({
      auditChainBreakIndex: -1,
      invalidLinkStatement: false,
      invalidKeyHistory: [],
      invalidGrants: [],
      invalidRevocations: [],
    });

    // Tampering with stored rotation_signatures to append a malformed null entry is flagged cleanly
    // in invalidKeyHistory instead of aborting verifyStoredIntegrity with a TypeError.
    const q = t.schema ? `${t.schema}.` : "";
    const runOwner = async (statements: readonly string[]) => {
      const base = process.env.TEST_DATABASE_URL;
      if (t.schema && base) {
        await runAdminPostgresSql(base, statements);
      } else {
        await t.node.runEffect(
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            Effect.forEach(statements, (stmt) => sql.unsafe(stmt).unprepared, { discard: true }),
          ),
        );
      }
    };
    await runOwner([
      `ALTER TABLE ${q}patient_key_history DISABLE TRIGGER USER`,
      `UPDATE ${q}patient_key_history SET rotation_signatures = rotation_signatures || '[null]'::jsonb WHERE organization_id = 'org-northside' AND link_generation = 2`,
      `ALTER TABLE ${q}patient_key_history ENABLE TRIGGER USER`,
    ]);
    const nullSigReport = await t.node.runEffect(verifyStoredIntegrity(northsideId, b.subject));
    expect(nullSigReport.invalidKeyHistory).toEqual([2]);

    // Tampering with stored rotation bytes in patient_key_history is also caught by verifyStoredIntegrity.
    await runOwner([
      `ALTER TABLE ${q}patient_key_history DISABLE TRIGGER USER`,
      `UPDATE ${q}patient_key_history SET rotation_signed_bytes = decode('00', 'hex') WHERE organization_id = 'org-northside' AND link_generation = 1`,
      `ALTER TABLE ${q}patient_key_history ENABLE TRIGGER USER`,
    ]);
    const tampered = await t.node.runEffect(verifyStoredIntegrity(northsideId, b.subject));
    expect(tampered.invalidKeyHistory).toEqual([1, 2]);
  });

  it("re-links a wallet that already knows the organization, re-signing what the node never saw", async () => {
    const { wallet, b } = await sharedPatient();
    const r = await northside().clinician.createAccessRequest({
      params: { subject: b.subject },
      payload: {
        categories: ["medications"],
        sensitivityScopes: [],
        purpose: { code: "other", text: "Follow-up" },
        requestedDurationDays: 7,
      },
    });
    await wallet.sync();
    // Queue an offline decline before re-linking: the node never saw it, so it still reports the request pending.
    const origFetch = t.fetch;
    const offlineWallet = await PatientWallet.open(wallet.internals.services, {
      now: () => t.clock.now(),
      fetch: async () => {
        throw new Error("offline");
      },
    });
    await offlineWallet.decline(r.id);
    // Reopen online and re-link: reconciliation MUST preserve the queued decline so adoptNewKey re-signs it.
    const onlineWallet = await PatientWallet.open(wallet.internals.services, {
      now: () => t.clock.now(),
      fetch: origFetch,
    });
    const old = conn(onlineWallet, "org-northside");
    await onlineWallet.relink(t.url, await relinkCode(b.subject));
    const now = conn(onlineWallet, "org-northside");
    expect(now.keyId).not.toBe(old.keyId);
    expect(now.status).toBe("active");
    // Keys in the vault: the new one active, the old one retired.
    const keys = await Effect.runPromise(onlineWallet.internals.services.vault.keys);
    const northsideKeys = keys.filter((k) => k.organizationId === "org-northside");
    expect(northsideKeys.find((k) => k.keyId === now.keyId)?.status).toBe("active");
    expect(northsideKeys.find((k) => k.keyId === old.keyId)?.status).toBe("retired");
    // The queued decline was preserved, re-signed under K'_O, and accepted by the node on sync.
    const chart = await northside().clinician.chart({ params: { subject: b.subject } });
    expect(chart.requests.find((x) => x.id === r.id)?.status).toBe("declined");
    // The re-published manifest is signed with K'_O.
    expect(chart.manifest).not.toBeNull();
  });

  it("refuses link codes for re-links, re-link codes for links, stale and expired codes, and rotations for another link", async () => {
    const { wallet, b } = await sharedPatient();
    const phone = await newWallet();
    // A link code is not a re-link code, and the other way around.
    const p = await northside().clinician.registerPatient({ payload: { displayName: "New", birthDate: "2000-01-01" } });
    const linkCode = (await northside().clinician.issueLinkCode({ params: { subject: p.subject } })).code;
    // Unknown, used, expired, stale and wrong-purpose codes all answer the same 404: no oracle.
    await expect(phone.redeemRelinkCode(t.url, linkCode)).rejects.toMatchObject({ status: 404 });
    const code = await relinkCode(b.subject);
    await expect(
      t.client().public.link({ payload: { code, patientKey: t.node.crypto.generateSigningKeyPair().publicKey } }),
    ).rejects.toMatchObject({ status: 404 });
    // Only a linked patient gets a re-link code.
    await expect(northside().clinician.issueRelinkCode({ params: { subject: p.subject } })).rejects.toMatchObject({
      status: 409,
    });
    // Another organization's clinician cannot issue one for this subject.
    await expect(harbor().clinician.issueRelinkCode({ params: { subject: b.subject } })).rejects.toMatchObject({
      status: 404,
    });

    // A rotation signed for another generation or key is refused, and does not consume the code.
    const pair = t.node.crypto.generateSigningKeyPair();
    const ticket = await phone.redeemRelinkCode(t.url, code);
    const rotation = (body: Partial<PatientKeyRotation>) => {
      const full: PatientKeyRotation = {
        type: "patient-key-rotation",
        organizationId: ticket.organization.id,
        subject: ticket.subject,
        linkGeneration: ticket.linkGeneration,
        oldKeyId: ticket.oldKeyId,
        newPublicKey: pair.publicKey,
        issuedAt: t.clock.now().toISOString(),
        ...body,
      };
      return sign(t.node.crypto, full, pair.seed);
    };
    await expect(
      t.client().public.relink({ payload: { code, rotation: rotation({ linkGeneration: 2 }) } }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      t.client().public.relink({ payload: { code, rotation: rotation({ subject: "someone-else" as Subject }) } }),
    ).rejects.toMatchObject({ status: 422 });
    // Not signed by the new key it introduces.
    const stranger = t.node.crypto.generateSigningKeyPair();
    const unsigned = sign(
      t.node.crypto,
      { ...rotation({}).body, newPublicKey: stranger.publicKey } satisfies PatientKeyRotation,
      pair.seed,
    );
    await expect(t.client().public.relink({ payload: { code, rotation: unsigned } })).rejects.toMatchObject({
      status: 422,
    });
    // The key of a current link is never reused.
    const reused = sign(
      t.node.crypto,
      { ...rotation({}).body, newPublicKey: conn(wallet, "org-harbor").publicKey } satisfies PatientKeyRotation,
      (await walletSeed(wallet, "org-harbor")) as SigningSeed,
    );
    await expect(t.client().public.relink({ payload: { code, rotation: reused } })).rejects.toMatchObject({
      status: 409,
    });
    // The code is still good after all of that.
    const ok = await t.client().public.relink({ payload: { code, rotation: rotation({}) } });
    expect(ok.linkGeneration).toBe(2);

    // A code issued for generation 1 is stale once another re-link moved the link on.
    const stale = await relinkCode(b.subject);
    expect((await phone.redeemRelinkCode(t.url, stale)).linkGeneration).toBe(2);
    await phone.relink(t.url, await relinkCode(b.subject));
    await expect(phone.redeemRelinkCode(t.url, stale)).rejects.toMatchObject({ status: 404 });

    // Codes expire after 15 minutes.
    const late = await relinkCode(b.subject);
    t.clock.advance(15 * MINUTE_MS);
    await expect(phone.redeemRelinkCode(t.url, late)).rejects.toMatchObject({ status: 404 });
  });

  it("lets exactly one of two concurrent re-links with the same code win", async () => {
    const { b } = await sharedPatient();
    const code = await relinkCode(b.subject);
    const [x, y] = [await newWallet(), await newWallet()];
    const results = await Promise.allSettled([x.relink(t.url, code), y.relink(t.url, code)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const generation = await t.node.runEffect(
      orgRead(
        "org-northside",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) =>
            sql<{ link_generation: number }>`SELECT link_generation FROM patient_links WHERE subject = ${b.subject}`,
        ),
      ),
    );
    expect(generation).toEqual([{ link_generation: 2 }]);
    expect((await auditLog("org-northside")).filter((e) => e.type === "patient-key-rotated")).toHaveLength(1);
  });

  it("recovers a committed re-link if the response drops before the device receives its token", async () => {
    const { b } = await sharedPatient();
    const code = await relinkCode(b.subject);

    // Intercept the first POST /relinks response AFTER the server commits it so the phone never sees it.
    let dropOnce = true;
    const flakyFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const res = await t.fetch(input, init);
      if (dropOnce && url.endsWith("/v1/relinks") && (init?.method ?? "GET").toUpperCase() === "POST") {
        dropOnce = false;
        throw new Error("Simulated connection drop after commit");
      }
      return res;
    };
    const phone = await openMemoryWallet({ now: () => t.clock.now(), fetch: flakyFetch });
    await expect(phone.relink(t.url, code)).rejects.toThrow("Simulated connection drop after commit");

    // A stranger presenting the already-used code without holding K'_O is still refused with 404.
    const stranger = await newWallet();
    await expect(stranger.relink(t.url, code)).rejects.toMatchObject({ status: 404 });

    // Retrying with the SAME code from the phone that holds K'_O recovers the committed transfer
    // without incrementing linkGeneration again, and restores working sync + reconciled grants.
    const recovered = await phone.relink(t.url, code);
    expect(recovered.linkGeneration).toBe(2);
    expect(recovered.status).toBe("active");
    expect(phone.grants()).toHaveLength(1);
    expect((await auditLog("org-northside")).filter((e) => e.type === "patient-key-rotated")).toHaveLength(1);
    await phone.sync();

    // Also verify recovery via a fresh clinician code when a second phone lost its first response
    // and cannot retry the original code (re-uses a fresh key rather than colliding with oldKeyId).
    const code2 = await relinkCode(b.subject);
    let dropSecond = true;
    const flakyFetch2: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const res = await t.fetch(input, init);
      if (dropSecond && url.endsWith("/v1/relinks") && (init?.method ?? "GET").toUpperCase() === "POST") {
        dropSecond = false;
        throw new Error("Dropped second response");
      }
      return res;
    };
    const phone2 = await openMemoryWallet({ now: () => t.clock.now(), fetch: flakyFetch2 });
    await expect(phone2.relink(t.url, code2)).rejects.toThrow("Dropped second response");
    const freshCode = await relinkCode(b.subject);
    const recoveredViaNewCode = await phone2.relink(t.url, freshCode);
    expect(recoveredViaNewCode.linkGeneration).toBe(4);
    expect(recoveredViaNewCode.status).toBe("active");
  });

  it("preserves re-link recovery across lock/reopen, keeps recovery tokens stable across overlapping retries, and rejects remote http:// URLs", async () => {
    const { b, grantId } = await sharedPatient();

    // Remote cleartext http:// addresses are rejected before sending any code (CWE-319).
    const probeWallet = await newWallet();
    await expect(probeWallet.redeemRelinkCode("http://clinic.example.org", "ABCD-1234")).rejects.toThrow("https://");
    await expect(probeWallet.relink("http://clinic.example.org", "ABCD-1234")).rejects.toThrow("https://");
    await expect(probeWallet.link("http://clinic.example.org", "ABCD-1234")).rejects.toThrow("https://");

    // 1. Lock/reopen recovery: persist the recovery proof before POST /relinks, drop the response,
    //    close the wallet (simulating mobile background lock), reopen on the same storage backend,
    //    and resume with the same re-link code.
    const code = await relinkCode(b.subject);
    const backend = makeMemoryWalletBackend({ crypto: t.node.crypto });
    let dropFirst = true;
    const flakyFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const res = await t.fetch(input, init);
      if (dropFirst && url.endsWith("/v1/relinks") && (init?.method ?? "GET").toUpperCase() === "POST") {
        dropFirst = false;
        throw new Error("Connection dropped before response");
      }
      return res;
    };
    const w1 = await PatientWallet.open(backend, {
      crypto: t.node.crypto,
      now: () => t.clock.now(),
      fetch: flakyFetch,
    });
    await expect(w1.relink(t.url, code)).rejects.toThrow("Connection dropped before response");
    const savedRotation = w1.meta.pendingRelinks?.[0]?.rotation;
    expect(savedRotation).toBeDefined();
    await w1.close();

    // Overlapping direct recovery retries: BOTH the first response's token AND subsequent retry
    // tokens remain valid in PostgreSQL (no process-local cache dependency), so delayed responses
    // never authenticate with an invalidated token.
    const r1 = await t.client().public.relink({ payload: { code, rotation: savedRotation as never } });
    const r2 = await t.client().public.relink({ payload: { code, rotation: savedRotation as never } });
    expect(r1.linkGeneration).toBe(2);
    expect(r2.linkGeneration).toBe(2);
    // Both r1 (earlier delayed response) and r2 (retry response) authenticate cleanly.
    await t.client(r1.deviceToken).device.feed({ query: {} });
    await t.client(r2.deviceToken).device.feed({ query: {} });

    // Reopen wallet from the same storage backend: redeemRelinkCode surfaces the saved ticket so
    // the mobile Settings confirmation flow can resume even though Core already marked the code used.
    const w2 = await PatientWallet.open(backend, {
      crypto: t.node.crypto,
      now: () => t.clock.now(),
      fetch: t.fetch,
    });
    const savedTicket = await w2.redeemRelinkCode(t.url, code);
    expect(savedTicket.organization.id).toBe(northsideId);
    expect(savedTicket.linkGeneration).toBe(1);
    const resumed = await w2.relink(t.url, code);
    expect(resumed.linkGeneration).toBe(2);
    expect(resumed.status).toBe("active");
    expect(w2.meta.pendingRelinks ?? []).toHaveLength(0);
    expect(w2.grants().some((g) => g.grant.body.id === grantId)).toBe(true);
    await w2.sync();
    // Remote kill revokes BOTH the primary token AND every recovery retry token in PostgreSQL.
    await northside().clinician.revokeDevice({ params: { subject: b.subject }, payload: { linkGeneration: 2 } });
    await expect(t.client(r1.deviceToken).device.feed({ query: {} })).rejects.toMatchObject({ status: 401 });
    await expect(t.client(r2.deviceToken).device.feed({ query: {} })).rejects.toMatchObject({ status: 401 });
    await expect(t.client(resumed.deviceToken).device.feed({ query: {} })).rejects.toMatchObject({ status: 401 });
  });

  it("verifies historical patient keys, grants, and K1-signed feed records on a fresh phone after clinic key rotation", async () => {
    const { b, grantId } = await sharedPatient();
    // Clinic signs off a record under O1 BEFORE rotating its signing key O1 -> O2.
    const preRotDraft = await northside().clinician.createDraft({
      params: { subject: b.subject },
      payload: {
        clientDraftId: globalThis.crypto.randomUUID(),
        category: "conditions",
        labels: [],
        content: { title: "Signed under O1" },
      },
    });
    const preRotVersion = (
      await northside().clinician.signOffDraft({
        params: { draftId: preRotDraft.id },
        payload: { expectedRevision: preRotDraft.revision },
      })
    ).header.body.versionId;

    // Clinic rotates its organization signing key O1 -> O2 AFTER the patient linked, received a record, and granted under O1.
    await t.node.runEffect(rotateOrganizationKey(northsideId));

    // A brand-new phone with NO backup re-links under O2: must verify the O1-signed historical link
    // statement, reconcile and revoke the active grant, AND preserve O1 across directory refresh on
    // sync (even if a later directory response omits the O1 -> O2 rotation) so O1-signed records verify.
    let omitRotations = false;
    const staleDirFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const res = await t.fetch(input, init);
      if (omitRotations && url.includes(`/organizations/${northsideId}/keys`)) {
        const dir = (await res.json()) as { organizationId: string; keys: unknown[]; rotations: unknown[] };
        return new Response(JSON.stringify({ ...dir, rotations: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return res;
    };
    const freshBackend = makeMemoryWalletBackend({ crypto: t.node.crypto, now: () => t.clock.now() });
    const freshPhone = await PatientWallet.open(freshBackend, {
      crypto: t.node.crypto,
      now: () => t.clock.now(),
      fetch: staleDirFetch,
    });
    const relinked = await freshPhone.relink(t.url, await relinkCode(b.subject));
    expect(relinked.linkGeneration).toBe(2);
    expect(freshPhone.grants().some((g) => g.grant.body.id === grantId && g.status === "active")).toBe(true);
    expect(freshPhone.records().some((r) => r.version.header.body.versionId === preRotVersion)).toBe(true);

    // Even when a later forced directory refresh omits the O1 -> O2 rotation, the already-verified
    // non-revoked predecessor O1 is retained in the org key chain.
    const chainBefore = freshPhone.organizationKeys(northsideId);
    expect(chainBefore).toHaveLength(2);
    omitRotations = true;
    await freshPhone.close();
    const reopened = await PatientWallet.open(freshBackend, {
      crypto: t.node.crypto,
      now: () => t.clock.now(),
      fetch: staleDirFetch,
    });
    await reopened.sync();
    expect(reopened.organizationKeys(northsideId).map((k) => k.keyId)).toEqual(chainBefore.map((k) => k.keyId));
    const rev = await reopened.revoke(grantId);
    expect(rev.applied).toBe(true);
    await reopened.close();
  });

  it("keeps recovery proof retryable when the key directory fails during fresh-phone re-link", async () => {
    const { b, grantId } = await sharedPatient();
    await t.node.runEffect(rotateOrganizationKey(northsideId));
    const code = await relinkCode(b.subject);

    let failDirectory = true;
    const flakyDirFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (failDirectory && url.includes(`/organizations/${northsideId}/keys`)) {
        return new Response(JSON.stringify({ message: "directory temporarily unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return t.fetch(input, init);
    };
    const backend = makeMemoryWalletBackend({ crypto: t.node.crypto, now: () => t.clock.now() });
    const phone = await PatientWallet.open(backend, {
      crypto: t.node.crypto,
      now: () => t.clock.now(),
      fetch: flakyDirFetch,
    });
    // First attempt commits POST /relinks on Core, then fails fetching the key directory: must NOT
    // clear `pendingRelinks` or drop the historical O1-signed grant.
    await expect(phone.relink(t.url, code)).rejects.toThrow();
    expect(phone.meta.pendingRelinks?.length).toBe(1);
    expect(phone.connections()).toHaveLength(0);

    // Once the directory endpoint recovers, retrying re-link reconciles the historical grant cleanly.
    failDirectory = false;
    const recovered = await phone.relink(t.url, code);
    expect(recovered.linkGeneration).toBe(2);
    expect(phone.meta.pendingRelinks ?? []).toHaveLength(0);
    expect(phone.grants().some((g) => g.grant.body.id === grantId && g.status === "active")).toBe(true);
    await phone.close();
  });

  it("ignores unauthenticated revocations served by a relaying candidate replacement endpoint", async () => {
    const { wallet, b } = await sharedPatient();
    const code = await relinkCode(b.subject);
    const relayUrl = "https://relay.test";
    // Capture a genuine A-signed ticket + re-link response BEFORE the clinic rotates A -> B.
    const realTicket = await t.client().public.redeemRelink({ payload: { code } });
    let capturedRelinkResponse: string | null = null;
    let rotatedKeyId = "";
    let relayPhase: "capture" | "replay" = "capture";
    const relayFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const rewritten = url.startsWith(relayUrl) ? `${t.url}${url.slice(relayUrl.length)}` : url;
      if (url.startsWith(relayUrl) && url.endsWith("/relinks/redeem")) {
        return new Response(JSON.stringify(realTicket), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.startsWith(relayUrl) && url.endsWith("/relinks")) {
        if (relayPhase === "capture") {
          const upstream = await t.fetch(rewritten, init);
          capturedRelinkResponse = await upstream.text();
          throw new Error("Relay dropped response");
        }
        return new Response(capturedRelinkResponse ?? "{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.startsWith(relayUrl) && url.includes(`/organizations/${northsideId}/keys`)) {
        const upstream = await t.fetch(rewritten, init);
        const dir = (await upstream.json()) as {
          organizationId: string;
          keys: { keyId: string; status: string; revokedAt: string | null }[];
          rotations: unknown[];
        };
        if (relayPhase === "replay" && rotatedKeyId) {
          // Malicious candidate falsifies status: "revoked" on rotated key B while replaying A's response.
          for (const k of dir.keys) {
            if (k.keyId === rotatedKeyId) {
              k.status = "revoked";
              k.revokedAt = t.clock.now().toISOString();
            }
          }
        }
        return new Response(JSON.stringify(dir), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return t.fetch(rewritten, init);
    };
    const backend = makeMemoryWalletBackend({ crypto: t.node.crypto, now: () => t.clock.now() });
    // Hydrate a wallet sharing `wallet`'s state so we can supply `relayFetch`.
    const snap = wallet.snapshot;
    for (const [k, v] of Object.entries(snap.connections)) {
      await Effect.runPromise(backend.repo.commit([{ table: "connections", key: k, value: v }]));
    }
    for (const seed of await Effect.runPromise(wallet.internals.services.vault.exportSeeds)) {
      await Effect.runPromise(backend.vault.importSeed(seed));
    }
    const w = await PatientWallet.open(backend, {
      crypto: t.node.crypto,
      now: () => t.clock.now(),
      fetch: relayFetch,
    });

    // Attempt 1: relay forwards to real clinic under key A, captures response, drops it.
    await expect(w.relink(relayUrl, code)).rejects.toThrow("Relay dropped response");
    // Clinic legitimately rotates A -> B before the patient retries.
    const rotated = await t.node.runEffect(rotateOrganizationKey(northsideId));
    rotatedKeyId = rotated.newKey.keyId;

    // Attempt 2: relay replays A-signed response + falsely marks B revoked in directory.
    relayPhase = "replay";
    const adopted = await w.relink(relayUrl, code);
    expect(adopted.linkGeneration).toBe(2);
    // Unauthenticated revocation of B from the candidate directory MUST NOT be persisted.
    expect(adopted.revokedOrgKeys ?? []).not.toContain(rotatedKeyId);
    expect(w.organizationKeys(northsideId).find((k) => k.keyId === rotatedKeyId)?.status).not.toBe("revoked");
    await w.close();
  });

  it("retains pendingRelinks on failed final flush and undoes unacknowledged grants in one atomic commit", async () => {
    const { wallet, b } = await sharedPatient();
    // Create a pending access request and approve it offline (unacknowledged grant).
    const req = await northside().clinician.createAccessRequest({
      params: { subject: b.subject },
      payload: {
        categories: ["allergies"],
        sensitivityScopes: [],
        purpose: { code: "other", text: "Unacked grant test" },
        requestedDurationDays: 7,
      },
    });
    await wallet.sync();
    // Simulate offline approval so the grant stays unacknowledged (`appliedAt === null`).
    const backend = makeMemoryWalletBackend({ crypto: t.node.crypto, now: () => t.clock.now() });
    for (const [k, v] of Object.entries(wallet.snapshot.connections)) {
      await Effect.runPromise(backend.repo.commit([{ table: "connections", key: k, value: v }]));
    }
    for (const [k, v] of Object.entries(wallet.snapshot.requests)) {
      await Effect.runPromise(backend.repo.commit([{ table: "requests", key: k, value: v }]));
    }
    for (const seed of await Effect.runPromise(wallet.internals.services.vault.exportSeeds)) {
      await Effect.runPromise(backend.vault.importSeed(seed));
      if (seed.organizationId === northsideId) {
        await Effect.runPromise(backend.vault.activate(seed.organizationId, seed.keyId));
      }
    }
    let failNextConnectionCommit = false;
    let failedBatchTables: string[] = [];
    const origCommit = backend.repo.commit;
    const wrappedRepo = {
      ...backend.repo,
      commit: (changes: Parameters<typeof origCommit>[0]) => {
        if (failNextConnectionCommit && changes.some((c) => c.table === "connections")) {
          failNextConnectionCommit = false;
          failedBatchTables = [...new Set(changes.map((c) => c.table))];
          return Effect.fail(new Error("Simulated disk write failure") as never);
        }
        return origCommit(changes);
      },
    };
    let offline = true;
    const toggleFetch: typeof globalThis.fetch = (input, init) => {
      if (offline) return Promise.reject(new Error("Offline"));
      return t.fetch(input, init);
    };
    const w = await PatientWallet.open(
      { repo: wrappedRepo, vault: backend.vault, attachments: backend.attachments },
      { crypto: t.node.crypto, now: () => t.clock.now(), fetch: toggleFetch },
    );
    const pendingGrantId = await w.approve(req.id, {
      categories: ["allergies"],
      includeSensitive: [],
      durationDays: 7,
    });
    expect(w.grants().find((g) => g.grant.body.id === pendingGrantId)?.appliedAt).toBeNull();

    // Go online and re-link, injecting a failure on the final atomic adoption commit.
    offline = false;
    const code = await relinkCode(b.subject);
    failNextConnectionCommit = true;
    await expect(w.relink(t.url, code)).rejects.toThrow("Simulated disk write failure");
    // Connection adoption, unacknowledged grant undo, and proof removal were batched in ONE commit
    // (no intermediate flush before adoption finished).
    expect(failedBatchTables).toEqual(expect.arrayContaining(["connections", "grants", "requests", "meta"]));
    // In-memory state and persisted proof must stay rolled back so retrying in the same session succeeds.
    expect(w.meta.pendingRelinks?.length).toBe(1);
    expect(conn(w, "org-northside").linkGeneration).toBe(1);
    expect(w.grants().some((g) => g.grant.body.id === pendingGrantId)).toBe(true);

    // Retry in the same session: succeeds cleanly, clears proof, and undoes the unacknowledged grant.
    const adopted = await w.relink(t.url, code);
    expect(adopted.linkGeneration).toBe(2);
    expect(w.meta.pendingRelinks ?? []).toHaveLength(0);
    expect(w.grants().some((g) => g.grant.body.id === pendingGrantId)).toBe(false);
    expect(w.pendingRequests().some((r) => r.request.body.id === req.id)).toBe(true);
    await w.close();
  });

  it("preserves a concurrent second clinic's staged re-link proof when the first clinic's delayed adoption commit fails", async () => {
    const { a, b } = await sharedPatient();
    const northsideCode = await relinkCode(b.subject);
    const harborCode = (await harbor().clinician.issueRelinkCode({ params: { subject: a.subject } })).code;

    const backend = makeMemoryWalletBackend({ crypto: t.node.crypto, now: () => t.clock.now() });
    let releaseDelayedFail!: () => void;
    let delayedCommitStarted!: () => void;
    const delayedCommitStartedPromise = new Promise<void>((r) => {
      delayedCommitStarted = r;
    });
    const delayedGate = new Promise<void>((r) => {
      releaseDelayedFail = r;
    });
    let interceptNorthsideAdopt = true;
    const origCommit = backend.repo.commit;
    const wrappedRepo = {
      ...backend.repo,
      commit: (changes: Parameters<typeof origCommit>[0]) => {
        if (interceptNorthsideAdopt && changes.some((c) => c.table === "connections" && c.key === northsideId)) {
          interceptNorthsideAdopt = false;
          return Effect.promise(async () => {
            delayedCommitStarted();
            await delayedGate;
          }).pipe(Effect.flatMap(() => Effect.fail(new Error("Delayed Northside adoption commit failure") as never)));
        }
        return origCommit(changes);
      },
    };

    let dropHarborRelinkResponse = true;
    const mixedFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const res = await t.fetch(input, init);
      if (dropHarborRelinkResponse && url.endsWith("/relinks")) {
        const cloned = (await res.clone().json()) as { organization?: { id?: string } };
        if (cloned.organization?.id === harborId) {
          dropHarborRelinkResponse = false;
          throw new Error("Harbor re-link response dropped after server commit");
        }
      }
      return res;
    };

    const w1 = await PatientWallet.open(
      { repo: wrappedRepo, vault: backend.vault, attachments: backend.attachments },
      { crypto: t.node.crypto, now: () => t.clock.now(), fetch: mixedFetch },
    );

    // 1. Start Northside re-link; pause inside its final adoption `repo.commit`.
    const northsideAttempt = w1.relink(t.url, northsideCode).then(
      () => null,
      (e: unknown) => e,
    );
    await delayedCommitStartedPromise;

    // 2. While Northside's adoption commit is pending, start Harbor re-link: wait until Harbor
    //    stages its `pendingRelinks` proof into `this.state.meta` + `this.dirty` and queues `flush()`.
    const harborAttempt = w1.relink(t.url, harborCode).then(
      () => null,
      (e: unknown) => e,
    );
    for (let i = 0; i < 100 && !w1.meta.pendingRelinks?.some((p) => p.organizationId === harborId); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(w1.meta.pendingRelinks?.some((p) => p.organizationId === harborId)).toBe(true);

    // 3. Now fail Northside's delayed adoption commit; Harbor's queued `flush()` runs right after,
    //    then Harbor's POST /relinks commits on Core and drops its response.
    releaseDelayedFail();
    expect(String(await northsideAttempt)).toMatch(/Delayed Northside adoption commit failure/);
    expect(String(await harborAttempt)).toMatch(/Harbor re-link response dropped after server commit/);

    // Both proofs must survive in memory AND on disk across close/reopen.
    expect(w1.meta.pendingRelinks?.map((p) => p.organizationId).sort()).toEqual([harborId, northsideId].sort());
    await w1.close();

    const w2 = await PatientWallet.open(backend, {
      crypto: t.node.crypto,
      now: () => t.clock.now(),
      fetch: t.fetch,
    });
    expect(w2.meta.pendingRelinks?.map((p) => p.organizationId).sort()).toEqual([harborId, northsideId].sort());
    const recoveredHarbor = await w2.relink(t.url, harborCode);
    expect(recoveredHarbor.organizationId).toBe(harborId);
    expect(recoveredHarbor.linkGeneration).toBe(2);
    const recoveredNorthside = await w2.relink(t.url, northsideCode);
    expect(recoveredNorthside.organizationId).toBe(northsideId);
    expect(recoveredNorthside.linkGeneration).toBe(2);
    expect(w2.meta.pendingRelinks ?? []).toHaveLength(0);
    await w2.close();
  });

  it("keeps concurrent discovery preferences and queued clinic proofs intact when an adoption commit fails", async () => {
    const { wallet, a, b } = await sharedPatient();
    const northsideCode = await relinkCode(b.subject);
    const harborCode = (await harbor().clinician.issueRelinkCode({ params: { subject: a.subject } })).code;

    const backend = makeMemoryWalletBackend({ crypto: t.node.crypto, now: () => t.clock.now() });
    // Restore Northside as `relink-required` (as after backup restore) while keeping Harbor linked.
    for (const [k, v] of Object.entries(wallet.snapshot.connections)) {
      const value =
        k === northsideId ? { ...v, status: "relink-required" as const, deviceToken: null, manifest: null } : v;
      await Effect.runPromise(backend.repo.commit([{ table: "connections", key: k, value }]));
    }
    for (const seed of await Effect.runPromise(wallet.internals.services.vault.exportSeeds)) {
      await Effect.runPromise(backend.vault.importSeed(seed));
    }

    let releasePriorFlush!: () => void;
    let priorFlushStarted!: () => void;
    const priorFlushStartedPromise = new Promise<void>((r) => {
      priorFlushStarted = r;
    });
    const priorFlushGate = new Promise<void>((r) => {
      releasePriorFlush = r;
    });
    let interceptMetaFlush = true;
    let failNorthsideAdopt = true;
    const origCommit = backend.repo.commit;
    const wrappedRepo = {
      ...backend.repo,
      commit: (changes: Parameters<typeof origCommit>[0]) => {
        if (interceptMetaFlush && changes.some((c) => c.table === "meta")) {
          interceptMetaFlush = false;
          return Effect.promise(async () => {
            priorFlushStarted();
            await priorFlushGate;
          }).pipe(Effect.flatMap(() => origCommit(changes)));
        }
        if (failNorthsideAdopt && changes.some((c) => c.table === "connections" && c.key === northsideId)) {
          const connChange = changes.find((c) => c.table === "connections" && c.key === northsideId);
          if ((connChange?.value as { status?: string } | null)?.status === "active") {
            failNorthsideAdopt = false;
            return Effect.fail(new Error("Simulated adoption commit failure") as never);
          }
        }
        return origCommit(changes);
      },
    };

    let dropHarborReply = true;
    const customFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const res = await t.fetch(input, init);
      if (dropHarborReply && url.endsWith("/relinks")) {
        const cloned = (await res.clone().json()) as { organization?: { id?: string } };
        if (cloned.organization?.id === harborId) {
          dropHarborReply = false;
          throw new Error("Harbor reply dropped");
        }
      }
      return res;
    };

    const w1 = await PatientWallet.open(
      { repo: wrappedRepo, vault: backend.vault, attachments: backend.attachments },
      { crypto: t.node.crypto, now: () => t.clock.now(), fetch: customFetch },
    );

    // Hold a prior metadata flush in `this.saving` while both Northside re-link and Harbor re-link
    // plus a same-clinic `setDiscoveryPreferences` execute concurrently.
    const priorMetaUpdate = w1.updateMeta({ lastBackupAt: t.clock.now().toISOString() });
    await priorFlushStartedPromise;

    const northsideAttempt = w1.relink(t.url, northsideCode).then(
      () => null,
      (e: unknown) => e,
    );
    const harborAttempt = w1.relink(t.url, harborCode).then(
      () => null,
      (e: unknown) => e,
    );
    const prefUpdate = w1.setDiscoveryPreferences(northsideId, { include: ["medications"], exclude: [] });

    // Wait until Harbor stages its proof into `meta.pendingRelinks` while `priorMetaUpdate` is still held.
    for (let i = 0; i < 100 && !w1.meta.pendingRelinks?.some((p) => p.organizationId === harborId); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    releasePriorFlush();

    await priorMetaUpdate;
    await prefUpdate;
    expect(String(await northsideAttempt)).toMatch(/Simulated adoption commit failure/);
    expect(String(await harborAttempt)).toMatch(/Harbor reply dropped/);
    await w1.close();

    // Reopen: Northside's discovery preference change and BOTH clinics' proofs must be persisted.
    const w2 = await PatientWallet.open(backend, {
      crypto: t.node.crypto,
      now: () => t.clock.now(),
      fetch: t.fetch,
    });
    expect(conn(w2, northsideId).status).toBe("relink-required");
    expect(conn(w2, northsideId).discovery.include).toEqual(["medications"]);
    expect(w2.meta.pendingRelinks?.map((p) => p.organizationId).sort()).toEqual([harborId, northsideId].sort());
    const recoveredHarbor = await w2.relink(t.url, harborCode);
    expect(recoveredHarbor.linkGeneration).toBe(2);
    const recoveredNorthside = await w2.relink(t.url, northsideCode);
    expect(recoveredNorthside.linkGeneration).toBe(2);
    expect(recoveredNorthside.discovery.include).toEqual(["medications"]);
    await w2.close();
  });

  it("waits for pending re-link adoption before signing a concurrent revoke and uses the replacement key", async () => {
    const { wallet, b, grantId } = await sharedPatient();
    const code = await relinkCode(b.subject);

    const backend = makeMemoryWalletBackend({ crypto: t.node.crypto, now: () => t.clock.now() });
    for (const [k, v] of Object.entries(wallet.snapshot.connections)) {
      await Effect.runPromise(backend.repo.commit([{ table: "connections", key: k, value: v }]));
    }
    for (const [k, v] of Object.entries(wallet.snapshot.grants)) {
      await Effect.runPromise(backend.repo.commit([{ table: "grants", key: k, value: v }]));
    }
    for (const seed of await Effect.runPromise(wallet.internals.services.vault.exportSeeds)) {
      await Effect.runPromise(backend.vault.importSeed(seed));
      if (seed.organizationId === northsideId) {
        await Effect.runPromise(backend.vault.activate(seed.organizationId, seed.keyId));
      }
    }

    let releaseAdopt!: () => void;
    let adoptStarted!: () => void;
    const adoptStartedPromise = new Promise<void>((r) => {
      adoptStarted = r;
    });
    const adoptGate = new Promise<void>((r) => {
      releaseAdopt = r;
    });
    let interceptAdopt = true;
    const origCommit = backend.repo.commit;
    const wrappedRepo = {
      ...backend.repo,
      commit: (changes: Parameters<typeof origCommit>[0]) => {
        if (interceptAdopt && changes.some((c) => c.table === "connections" && c.key === northsideId)) {
          interceptAdopt = false;
          return Effect.promise(async () => {
            adoptStarted();
            await adoptGate;
          }).pipe(Effect.flatMap(() => origCommit(changes)));
        }
        return origCommit(changes);
      },
    };

    const w = await PatientWallet.open(
      { repo: wrappedRepo, vault: backend.vault, attachments: backend.attachments },
      { crypto: t.node.crypto, now: () => t.clock.now(), fetch: t.fetch },
    );

    const relinkPromise = w.relink(t.url, code);
    await adoptStartedPromise;
    // Trigger `revoke()` while `vault.activate` already retired the old key and adoption commit is pending.
    const revokePromise = w.revoke(grantId);
    releaseAdopt();

    const adopted = await relinkPromise;
    const revResult = await revokePromise;
    expect(adopted.linkGeneration).toBe(2);
    expect(revResult.applied).toBe(true);
    const chart = await northside().clinician.chart({ params: { subject: b.subject } });
    expect(chart.grants.find((g) => g.id === grantId)?.status).toBe("revoked");
    await w.close();
  });
});

/** Copies a wallet's connections, grants, requests and seeds into a fresh memory backend. */
async function cloneIntoBackend(wallet: PatientWallet) {
  const backend = makeMemoryWalletBackend({ crypto: t.node.crypto, now: () => t.clock.now() });
  for (const table of ["connections", "grants", "requests"] as const) {
    for (const [k, v] of Object.entries(wallet.snapshot[table])) {
      await Effect.runPromise(backend.repo.commit([{ table, key: k, value: v }]));
    }
  }
  for (const seed of await Effect.runPromise(wallet.internals.services.vault.exportSeeds)) {
    await Effect.runPromise(backend.vault.importSeed(seed));
    if (seed.status === "active") await Effect.runPromise(backend.vault.activate(seed.organizationId, seed.keyId));
  }
  return backend;
}

describe("re-link adoption guards", () => {
  it("keeps same-clinic signing blocked after reopening a wallet whose adoption commit failed, until re-link succeeds", async () => {
    const { wallet, a, b, grantId } = await sharedPatient();
    // A Northside record Harbor can later ask for (discovery lists categories held elsewhere).
    const nd = await northside().clinician.createDraft({
      params: { subject: b.subject },
      payload: {
        clientDraftId: globalThis.crypto.randomUUID(),
        category: "immunizations",
        labels: [],
        content: { title: "Tetanus booster" },
      },
    });
    await northside().clinician.signOffDraft({
      params: { draftId: nd.id },
      payload: { expectedRevision: nd.revision },
    });
    await wallet.sync();
    const backend = await cloneIntoBackend(wallet);
    let failAdoption = true;
    const origCommit = backend.repo.commit;
    const failingRepo = {
      ...backend.repo,
      commit: (changes: Parameters<typeof origCommit>[0]) => {
        if (failAdoption && changes.some((c) => c.table === "connections" && c.key === northsideId)) {
          failAdoption = false;
          return Effect.fail(new Error("Simulated disk write failure") as never);
        }
        return origCommit(changes);
      },
    };
    const opts = { crypto: t.node.crypto, now: () => t.clock.now(), fetch: t.fetch };
    const w = await PatientWallet.open({ ...backend, repo: failingRepo }, opts);
    const code = await relinkCode(b.subject);
    await expect(w.relink(t.url, code)).rejects.toThrow("Simulated disk write failure");
    await w.close();

    // Unlock again: the vault already activated K'_O, the stored connection still names the old key.
    const reopened = await PatientWallet.open(backend, opts);
    await expect(reopened.revoke(grantId)).rejects.toThrow("Re-link recovery did not finish");
    // Only Northside is blocked: Harbor's stored key is still active, so Harbor consent still signs.
    const hr = await harbor().clinician.createAccessRequest({
      params: { subject: a.subject },
      payload: {
        categories: ["immunizations"],
        sensitivityScopes: [],
        purpose: { code: "other", text: "Harbor still signs" },
        requestedDurationDays: 7,
      },
    });
    await reopened.sync().catch(() => undefined);
    await reopened.decline(hr.id);
    const harborChart = await harbor().clinician.chart({ params: { subject: a.subject } });
    expect(harborChart.requests.find((x) => x.id === hr.id)?.status).toBe("declined");

    const adopted = await reopened.relink(t.url, code);
    expect(adopted.linkGeneration).toBe(2);
    const rev = await reopened.revoke(grantId);
    expect(rev.applied).toBe(true);
    // A remote kill aimed at the generation the patient saw before adoption never hits the replacement.
    await expect(reopened.revokeLostDevice("org-northside", 1)).rejects.toThrow("newer link generation");
    await reopened.close();
  });

  it("rejects a delayed older re-link response without reactivating its key or overwriting the newer link", async () => {
    const { wallet, b } = await sharedPatient();
    const backend = await cloneIntoBackend(wallet);
    let holdNext = true;
    let release!: () => void;
    const released = new Promise<void>((r) => {
      release = r;
    });
    let reached!: () => void;
    const reachedHold = new Promise<void>((r) => {
      reached = r;
    });
    const holdingFetch: typeof globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (holdNext && req.method === "POST" && new URL(req.url).pathname.endsWith("/relinks")) {
        holdNext = false;
        const res = await t.fetch(input, init);
        reached();
        await released;
        return res;
      }
      return t.fetch(input, init);
    };
    const w = await PatientWallet.open(backend, {
      crypto: t.node.crypto,
      now: () => t.clock.now(),
      fetch: holdingFetch,
    });
    // Core commits generation 2, but its response is delayed.
    const first = w.relink(t.url, await relinkCode(b.subject));
    await reachedHold;
    // Generation 3 is issued and adopted first.
    const second = await w.relink(t.url, await relinkCode(b.subject));
    expect(second.linkGeneration).toBe(3);
    release();
    await expect(first).rejects.toThrow("A newer re-link already replaced this one");
    expect(conn(w, "org-northside").linkGeneration).toBe(3);
    expect(conn(w, "org-northside").keyId).toBe(second.keyId);
    const active = (await Effect.runPromise(backend.vault.keys)).filter(
      (k) => k.organizationId === northsideId && k.status === "active",
    );
    expect(active.map((k) => k.keyId)).toEqual([second.keyId]);
    await w.sync();
    await w.close();
  });
  it("adopts a newer re-link whose pending key an older delayed activation retired", async () => {
    const { wallet, b } = await sharedPatient();
    const backend = await cloneIntoBackend(wallet);
    const held: { reached: Promise<void>; release: () => void }[] = [];
    const nextHold = () => {
      let release!: () => void;
      let reached!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const reachedP = new Promise<void>((r) => {
        reached = r;
      });
      held.push({ reached: reachedP, release });
      return { gate, reached };
    };
    const holdingFetch: typeof globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.method === "POST" && new URL(req.url).pathname.endsWith("/relinks")) {
        const { gate, reached } = nextHold();
        const res = await t.fetch(input, init);
        reached();
        await gate;
        return res;
      }
      return t.fetch(input, init);
    };
    const w = await PatientWallet.open(backend, {
      crypto: t.node.crypto,
      now: () => t.clock.now(),
      fetch: holdingFetch,
    });
    // Core commits generation 2 (K2) and then generation 3 (K3) while both responses wait.
    const heldAt = (i: number) =>
      new Promise<void>((r) => {
        const poll = () => (held[i] ? void held[i].reached.then(r) : void setTimeout(poll, 5));
        poll();
      });
    const gen2 = w.relink(t.url, await relinkCode(b.subject));
    await heldAt(0);
    const gen3 = w.relink(t.url, await relinkCode(b.subject));
    await heldAt(1);
    // Generation 2 lands first: activating K2 retires the still-pending K3.
    held[0]?.release();
    expect((await gen2).linkGeneration).toBe(2);
    // Generation 3 is newer, so it is still adopted.
    held[1]?.release();
    const adopted = await gen3;
    expect(adopted.linkGeneration).toBe(3);
    expect(conn(w, "org-northside").keyId).toBe(adopted.keyId);
    const active = (await Effect.runPromise(backend.vault.keys)).filter(
      (k) => k.organizationId === northsideId && k.status === "active",
    );
    expect(active.map((k) => k.keyId)).toEqual([adopted.keyId]);
    await w.close();
  });
});

describe("remote kill", () => {
  it("lets a clinician revoke a lost device after proofing; the wallet sees it, and a re-link restores access", async () => {
    const { wallet, a, b } = await sharedPatient();
    const device = t.client(conn(wallet, "org-northside").deviceToken);
    // Stale generation is rejected with 409 Conflict instead of revoking a different device.
    await expect(
      northside().clinician.revokeDevice({ params: { subject: b.subject }, payload: { linkGeneration: 2 } }),
    ).rejects.toMatchObject({ status: 409 });

    const res = await northside().clinician.revokeDevice({
      params: { subject: b.subject },
      payload: { linkGeneration: 1 },
    });
    expect(res.linkGeneration).toBe(1);
    // Idempotent for the same generation, and emits exactly one audit event.
    expect(
      await northside().clinician.revokeDevice({ params: { subject: b.subject }, payload: { linkGeneration: 1 } }),
    ).toEqual(res);
    await expect(device.device.feed({ query: {} })).rejects.toMatchObject({ status: 401 });
    const patient = (await northside().clinician.listPatients()).patients.find((p) => p.subject === b.subject);
    expect(patient?.deviceRevokedAt).toBe(res.revokedAt);
    expect(patient?.linkGeneration).toBe(1);
    const killEvents = (await auditLog("org-northside")).filter(
      (e) => e.type === "device-revoked" && e.subject === b.subject && e.details.linkGeneration === 1,
    );
    expect(killEvents).toHaveLength(1);

    // Queue a new Harbor record after Northside's kill: the wallet must still process Harbor's feed.
    const harborDraft = await harbor().clinician.createDraft({
      params: { subject: a.subject },
      payload: {
        clientDraftId: globalThis.crypto.randomUUID(),
        category: "conditions",
        labels: [],
        content: { title: "Post-kill Harbor note" },
      },
    });
    const harborNewVersion = (
      await harbor().clinician.signOffDraft({
        params: { draftId: harborDraft.id },
        payload: { expectedRevision: harborDraft.revision },
      })
    ).header.body.versionId;

    await wallet.sync().catch(() => undefined);
    expect(conn(wallet, "org-northside").status).toBe("device-revoked");
    expect(conn(wallet, "org-harbor").status).toBe("active");
    expect(wallet.records().some((r) => r.version.header.body.versionId === harborNewVersion)).toBe(true);
    await t.client(conn(wallet, "org-harbor").deviceToken).device.feed({ query: {} });

    await wallet.relink(t.url, await relinkCode(b.subject));
    expect(conn(wallet, "org-northside").status).toBe("active");
    const after = (await northside().clinician.listPatients()).patients.find((p) => p.subject === b.subject);
    expect(after?.deviceRevokedAt).toBeNull();
    expect(after?.linkGeneration).toBe(2);
    // A delayed clinician revoke targeting generation 1 cannot revoke the replacement generation 2 device.
    await expect(
      northside().clinician.revokeDevice({ params: { subject: b.subject }, payload: { linkGeneration: 1 } }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("lets the patient kill a lost device with a key restored from a backup, and nothing else", async () => {
    const { wallet: lost, b } = await sharedPatient();
    const lostConn = conn(lost, "org-northside");
    const phone = await newWallet();
    for (const seed of await Effect.runPromise(lost.internals.services.vault.exportSeeds)) {
      await Effect.runPromise(phone.internals.services.vault.importSeed(seed));
    }
    const restoredSeed = (await Effect.runPromise(phone.internals.services.vault.exportSeeds)).find(
      (s) => s.keyId === lostConn.keyId,
    )?.seed as SigningSeed;
    const revocation = (body: Partial<DeviceRevocation>, seed = restoredSeed) =>
      sign(
        t.node.crypto,
        {
          type: "device-revocation",
          organizationId: northsideId,
          subject: b.subject,
          linkGeneration: 1,
          issuedAt: t.clock.now().toISOString(),
          ...body,
        } satisfies DeviceRevocation,
        seed,
      );
    // A retired key restored from a backup never signs consent.
    await expect(
      Effect.runPromise(
        phone.internals.services.vault.sign(lostConn.organizationId, lostConn.keyId, {
          type: "revocation",
        }),
      ),
    ).rejects.toMatchObject({ reason: "not-allowed" });
    // Wrong key, unlinked subject, unknown org: all return the same 422 (no link-status oracle).
    const stranger = t.node.crypto.generateSigningKeyPair();
    const unlinked = await northside().clinician.registerPatient({
      payload: { displayName: "Unlinked Patient", birthDate: "1990-01-01" },
    });
    await expect(
      t.client().public.revokeDevice({ payload: { revocation: revocation({}, stranger.seed) } }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      t
        .client()
        .public.revokeDevice({ payload: { revocation: revocation({ subject: unlinked.subject }, stranger.seed) } }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      t.client().public.revokeDevice({
        payload: { revocation: revocation({ organizationId: OrganizationId.make("org-nowhere") }, stranger.seed) },
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      t.client().public.revokeDevice({ payload: { revocation: revocation({ linkGeneration: 2 }) } }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      t.client().public.revokeDevice({
        payload: {
          revocation: revocation({ issuedAt: new Date(t.clock.now().getTime() + 60 * MINUTE_MS).toISOString() }),
        },
      }),
    ).rejects.toMatchObject({ status: 422 });

    const res = await t.client().public.revokeDevice({ payload: { revocation: revocation({}) } });
    expect(res.linkGeneration).toBe(1);
    await expect(t.client(lostConn.deviceToken).device.feed({ query: {} })).rejects.toMatchObject({ status: 401 });
    // Harbor's credential is untouched: a kill is per organization.
    await t.client(conn(lost, "org-harbor").deviceToken).device.feed({ query: {} });
    const kill = (await auditLog("org-northside")).find((e) => e.type === "device-revoked");
    expect(kill?.actor).toEqual({ kind: "patient", id: b.subject });

    // After a re-link, the retired key's kill no longer applies to the new link.
    await phone.relink(t.url, await relinkCode(b.subject));
    await expect(t.client().public.revokeDevice({ payload: { revocation: revocation({}) } })).rejects.toMatchObject({
      status: 422,
    });
    await t.client(conn(phone, "org-northside").deviceToken).device.feed({ query: {} });
  });
});

describe("organization key directory", () => {
  it("keeps records signed by an older key retryable when the key directory fails during linking", async () => {
    const a = await harbor().clinician.registerPatient({
      payload: { displayName: "Sam Ortiz", birthDate: "1975-02-01" },
    });
    const d = await harbor().clinician.createDraft({
      params: { subject: a.subject },
      payload: {
        clientDraftId: globalThis.crypto.randomUUID(),
        category: "allergies",
        labels: [],
        content: { title: "Latex allergy" },
      },
    });
    await harbor().clinician.signOffDraft({
      params: { draftId: d.id },
      payload: { expectedRevision: d.revision },
    });
    await t.node.runEffect(rotateOrganizationKey(harborId));

    let failDirectory = true;
    const wallet = await openMemoryWallet({
      now: () => t.clock.now(),
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        return failDirectory && url.includes(`/organizations/${harborId}/keys`)
          ? new Response("{}", { status: 503 })
          : t.fetch(input, init);
      },
    });
    const { code } = await harbor().clinician.issueLinkCode({ params: { subject: a.subject } });
    // The link itself is committed; only reading the records needs the directory.
    await wallet.link(t.url, code).catch(() => undefined);
    expect(conn(wallet, harborId).status).toBe("active");
    await expect(wallet.sync()).rejects.toThrow();
    expect(wallet.records()).toHaveLength(0);

    failDirectory = false;
    await wallet.sync();
    expect(wallet.records()).toHaveLength(1);
  });

  it("publishes public keys and rotations, and the wallet follows a rotation from its pinned key", async () => {
    const { wallet, b } = await sharedPatient();
    const pinned = conn(wallet, "org-northside").organizationKey;
    const rotated = await t.node.runEffect(rotateOrganizationKey(northsideId));
    const dir = await t.client().public.organizationKeys({ params: { organizationId: northsideId } });
    expect(dir.keys.map((k) => k.status).sort()).toEqual(["active", "retired"]);
    expect(dir.rotations).toHaveLength(1);
    // Check JSON property names rather than random base64url key/signature bytes (which can contain "seed").
    expect(JSON.stringify(dir)).not.toMatch(/"[^"]*(?:seed|private)[^"]*"\s*:/i);
    await expect(
      t.client().public.organizationKeys({ params: { organizationId: OrganizationId.make("org-nowhere") } }),
    ).rejects.toMatchObject({ status: 404 });

    // Northside signs a new request under its new key; the wallet follows the chain and accepts it.
    const r = await northside().clinician.createAccessRequest({
      params: { subject: b.subject },
      payload: {
        categories: ["medications"],
        sensitivityScopes: [],
        purpose: { code: "other", text: "After rotation" },
        requestedDurationDays: 7,
      },
    });
    await wallet.sync();
    expect(wallet.pendingRequests().map((x) => x.request.body.id)).toContain(r.id);
    const chain = wallet.organizationKeys("org-northside");
    expect(chain.map((k) => k.publicKey)).toEqual([pinned, rotated.newKey.publicKey]);
    expect(conn(wallet, "org-northside").organizationKey).toBe(pinned);

    // A re-link after the rotation: the link statement is signed by the new key, which chains to the pin.
    await wallet.relink(t.url, await relinkCode(b.subject));
    expect(conn(wallet, "org-northside").linkStatement.signatures[0]?.keyId).toBe(rotated.newKey.keyId);
  });
});

describe("end-to-end backup -> staged restore -> remote kill -> re-link", () => {
  it("restores a wallet onto a new device, kills the lost device, re-links with historical evidence, and keeps grants valid", async () => {
    const fastArgon2: Argon2idShape = {
      name: "test-fast",
      derive: async (password, salt, params) =>
        t.node.crypto.hkdf(password, salt, utf8Encode("custody-e2e-kdf"), params.length),
    };
    const { wallet: lost, a, b, grantId, versions } = await sharedPatient();
    const dmk = t.node.crypto.randomBytes(32);
    const { recoveryCode } = await setupRecoveryCode(lost.internals.services.vault, dmk, {
      crypto: t.node.crypto,
      argon2: fastArgon2,
      now: () => t.clock.now(),
    });
    const { bytes: backupBytes } = await exportBackupToBytes(lost, {
      crypto: t.node.crypto,
      now: () => t.clock.now(),
    });

    // New device restores the backup into its own staging area.
    const dest = makeMemoryWalletBackend({ crypto: t.node.crypto, now: () => t.clock.now() });
    await restoreBackup(backupBytes, recoveryCode, dest.stagingTarget, {
      crypto: t.node.crypto,
      argon2: fastArgon2,
      now: () => t.clock.now(),
    });
    const restored = await PatientWallet.open(dest, { now: () => t.clock.now(), fetch: t.fetch });
    expect(conn(restored, "org-northside").status).toBe("relink-required");
    expect(conn(restored, "org-northside").deviceToken).toBeNull();

    // Remote kill the lost device using the restored (retired) key before re-linking.
    const killRes = await restored.revokeLostDevice("org-northside", conn(restored, "org-northside").linkGeneration);
    expect(killRes.revokedAt).toBeTruthy();
    await expect(t.client(conn(lost, "org-northside").deviceToken).device.feed({ query: {} })).rejects.toMatchObject({
      status: 401,
    });

    // Re-link at Northside with a clinician-issued re-link code: adds fresh K'_O and optional K_O evidence.
    await restored.relink(t.url, await relinkCode(b.subject));
    expect(conn(restored, "org-northside").status).toBe("active");
    expect(conn(restored, "org-northside").linkGeneration).toBe(2);

    // Existing grant survived the rotation and can now be revoked with K'_O.
    const chartBefore = await northside().clinician.chart({ params: { subject: b.subject } });
    expect(chartBefore.grants.find((g) => g.id === grantId)?.status).toBe("active");
    const rev = await restored.revoke(grantId);
    expect(rev.applied).toBe(true);
    // A correction after restore and revocation still reaches the prior recipient.
    const allergy = lost.records().find((r) => r.version.header.body.versionId === versions["Latex allergy"]);
    if (!allergy) throw new Error("Missing shared allergy");
    await restored.relink(t.url, (await harbor().clinician.issueRelinkCode({ params: { subject: a.subject } })).code);
    await harbor().encounters.retractRecord({
      params: { recordId: allergy.version.header.body.recordId },
      payload: { status: "retracted-wrong-patient", reason: "Misfiled" },
    });
    await restored.sync();
    await restored.sync();
    expect((await auditLog("org-northside")).filter((e) => e.type === "record-status-received")).toHaveLength(1);
    const report = await t.node.runEffect(verifyStoredIntegrity(northsideId, b.subject));
    expect(report).toMatchObject({
      auditChainBreakIndex: -1,
      invalidLinkStatement: false,
      invalidKeyHistory: [],
      invalidGrants: [],
      invalidRevocations: [],
    });
  });
});
