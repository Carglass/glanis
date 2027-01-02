import { OrganizationId, type Signature, Subject } from "@glanis/domain";
import { makeMemoryWalletBackend, PatientWallet } from "@glanis/patient-core";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { listAudit } from "../repos/audit";
import { revokeDeviceToken } from "../repos/patients";
import { orgRead, orgTransaction } from "../services/context";
import { revokeOrganizationKey, rotateOrganizationKey } from "../services/org-keys";
import { startTestNode, type TestNode } from "./testing";

const ORG = OrganizationId.make("org-northside");
const POLL_MS = 15_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

let t: TestNode;
beforeEach(async () => {
  t = await startTestNode();
});
afterEach(() => t.close());

const physician = () => t.clinician("dev-brandt");
const auditLength = async () => (await t.node.runEffect(orgRead(ORG, listAudit(ORG)))).length;

const sign = async (subject: Subject, category: "conditions" | "results" | "imaging", title: string) => {
  const c = physician().clinician;
  const d = await c.createDraft({
    params: { subject },
    payload: { clientDraftId: globalThis.crypto.randomUUID(), category, labels: [], content: { title } } as never,
  });
  await c.signOffDraft({ params: { draftId: d.id }, payload: { expectedRevision: d.revision } });
};

/** A linked, synced wallet that records the status of each of its feed polls. */
async function linkedPatient(displayName: string, phoneSkewMs = 0) {
  const { subject } = await physician().clinician.registerPatient({
    payload: { displayName, birthDate: "1990-07-15", confirmDistinct: true },
  });
  const polls: number[] = [];
  const net = { grantsBlocked: false };
  const backend = makeMemoryWalletBackend({ crypto: t.node.crypto });
  const options = {
    crypto: t.node.crypto,
    now: () => new Date(t.clock.now().getTime() + phoneSkewMs),
    fetch: async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (net.grantsBlocked && pathname === "/v1/grants") throw new TypeError("offline");
      const res = await t.fetch(request);
      if (pathname === "/v1/feed") polls.push(res.status);
      return res;
    },
  };
  const wallet = await PatientWallet.open(backend, options);
  const { code } = await physician().clinician.issueLinkCode({ params: { subject } });
  const conn = await wallet.link(t.url, code);
  await wallet.sync();
  await wallet.sync();
  polls.length = 0;
  const after = () => wallet.snapshot.cursors[ORG]?.cursor ?? 0;
  const poll = (ifNoneMatch?: string) =>
    t.fetch(`${t.url}/v1/feed?after=${after()}`, {
      headers: {
        authorization: `Bearer ${conn.deviceToken}`,
        ...(ifNoneMatch === undefined ? {} : { "if-none-match": ifNoneMatch }),
      },
    });
  /** The tag of a full read made now. */
  const freshTag = async () => (await poll()).headers.get("etag") as string;
  const reopen = () => PatientWallet.open(backend, options);
  return { subject: Subject.make(subject), wallet, reopen, polls, net, poll, freshTag };
}

describe("idle feed polls", () => {
  it("answers 304 to every idle wallet of a clinic without audit rows, whatever else happens there", async () => {
    const a = await linkedPatient("Ada Idle");
    const b = await linkedPatient("Ben Idle");
    const before = await auditLength();
    for (let i = 0; i < 3; i++) {
      t.clock.advance(POLL_MS);
      await a.wallet.sync();
      await b.wallet.sync();
    }
    expect([...a.polls, ...b.polls]).toEqual([304, 304, 304, 304, 304, 304]);
    expect(await auditLength()).toBe(before);

    // Staff work on one patient moves the clinic's audit head: only that patient has news.
    await sign(a.subject, "conditions", "Asthma");
    expect(await auditLength()).toBeGreaterThan(before);
    await a.wallet.sync();
    await b.wallet.sync();
    expect(a.polls.at(-1)).toBe(200);
    expect(a.wallet.records()).toHaveLength(1);
    expect(b.polls.at(-1)).toBe(304);
    await a.wallet.close();
    await b.wallet.close();
  });

  it("returns the caller's own tag, never the current head", async () => {
    const a = await linkedPatient("Ada Tag");
    const b = await linkedPatient("Ben Tag");
    const tag = await a.freshTag();
    expect(await b.freshTag()).not.toBe(tag);
    const res = await a.poll(tag);
    expect(res.status).toBe(304);
    expect(res.headers.get("etag")).toBe(tag);
    await a.wallet.close();
    await b.wallet.close();
  });

  it("gives a full read for `*` and for malformed, unknown, forked and genesis tags", async () => {
    const { poll, freshTag, wallet } = await linkedPatient("Ada Forged");
    const tag = await freshTag();
    const [, seq, head, keyId] = /^W\/"(\d+):([^:]+):([^:]+)"$/.exec(tag) as unknown as [
      string,
      string,
      string,
      string,
    ];
    const zeros = "A".repeat(64);
    for (const forged of [
      "*",
      "nonsense",
      `W/"${seq}:${head}"`,
      `W/"${"9".repeat(30)}:${head}:${keyId}"`,
      `W/"${Number(seq) + 1000}:${head}:${keyId}"`,
      `W/"${Number(seq) - 1}:${head}:${keyId}"`,
      `W/"${seq}:${zeros}:${keyId}"`,
      `W/"${seq}:${head}:${zeros}"`,
      `W/"0:${zeros}:${keyId}"`,
    ]) {
      expect((await poll(forged)).status, forged).toBe(200);
    }
    expect((await poll(tag)).status).toBe(304);
    await wallet.close();
  });

  it("forces a full read after the clinic rotates its key, and fails loudly once its only active key is revoked", async () => {
    const { wallet, polls, poll, freshTag } = await linkedPatient("Ada Keys");
    const oldTag = await freshTag();
    const signedBy = () =>
      wallet
        .checkpoints(ORG)
        .at(-1)
        ?.signatures.map((s: Signature) => s.keyId);

    const { newKey } = await t.node.runEffect(rotateOrganizationKey(ORG));
    expect((await poll(oldTag)).status).toBe(200);
    await wallet.sync();
    expect(polls).toEqual([200]);
    expect(signedBy()).toEqual([newKey.keyId]);
    await wallet.sync();
    expect(polls).toEqual([200, 304]);

    const newTag = await freshTag();
    await t.node.runEffect(revokeOrganizationKey(ORG, newKey.keyId));
    expect((await poll(newTag)).status).toBeGreaterThanOrEqual(500);
    await expect(wallet.sync()).rejects.toThrow();
    expect(polls.at(-1)).toBeGreaterThanOrEqual(500);
    await wallet.close();
  });

  it("releases a due report to a device whose tag still matches", async () => {
    await t.clinician("dev-admin").terminology.putClinicalSettings({
      payload: {
        terminologyRegion: "eu",
        unitSystem: "metric",
        imagingRelease: "clinician-review",
        imagingHoldDays: 1,
        criticalReviewMinutes: 60,
      },
    });
    const { subject, wallet, poll, freshTag } = await linkedPatient("Ada Hold");
    await sign(subject, "imaging", "Chest X-ray report");
    await wallet.sync();
    const tag = await freshTag();
    expect((await poll(tag)).status).toBe(304);
    t.clock.advance(DAY_MS);
    const due = await poll(tag);
    expect(due.status).toBe(200);
    expect(((await due.json()) as { entries: { kind: string }[] }).entries.map((e) => e.kind)).toContain(
      "record-version",
    );
    await wallet.close();
  });

  it("refuses a revoked device whose tag still matches", async () => {
    const { subject, wallet, poll, freshTag } = await linkedPatient("Ada Revoked");
    const tag = await freshTag();
    await t.node.runEffect(orgTransaction(ORG, revokeDeviceToken(ORG, subject, t.clock.now().toISOString())));
    expect((await poll(tag)).status).toBe(401);
    await wallet.close();
  });

  it.each([
    ["in step with", 0],
    ["ahead of", 3 * HOUR_MS],
    ["behind", -3 * HOUR_MS],
  ])("refreshes a checkpoint held for an hour on a phone clock %s the clinic's", async (_, skewMs) => {
    const { wallet, polls } = await linkedPatient("Ada Old", skewMs);
    const seq = () => wallet.checkpoints(ORG).at(-1)?.body.seq as number;
    const first = seq();
    // Replaying the held checkpoint does not renew its age.
    for (let i = 0; i < 3; i++) {
      t.clock.advance(HOUR_MS / 4);
      await wallet.sync();
    }
    expect(polls).toEqual([304, 304, 304]);
    expect(seq()).toBe(first);
    t.clock.advance(HOUR_MS / 4);
    await wallet.sync();
    expect(polls.at(-1)).toBe(200);
    expect(seq()).toBeGreaterThan(first);
    // The new one is held for its own hour.
    t.clock.advance(HOUR_MS / 2);
    await wallet.sync();
    expect(polls.at(-1)).toBe(304);
    await wallet.close();
  });

  it("re-reads the clinic's key directory after an hour on the phone's clock", async () => {
    const { wallet } = await linkedPatient("Ada Directory");
    let reads = 0;
    const { fetch } = t;
    t.fetch = (input, init) => {
      if (new Request(input, init).url.endsWith("/keys")) reads++;
      return fetch(input, init);
    };
    t.clock.advance(HOUR_MS - 1);
    await wallet.sync();
    expect(reads).toBe(0);
    t.clock.advance(1);
    await wallet.sync();
    expect(reads).toBe(1);
    await wallet.close();
  });

  it("reuses the stored checkpoint after a reopen until it is an hour old", async () => {
    const { wallet, reopen, polls } = await linkedPatient("Ada Reopen");
    await wallet.close();
    const second = await reopen();
    await second.sync();
    expect(polls).toEqual([304]);
    await second.close();
    t.clock.advance(HOUR_MS);
    const third = await reopen();
    await third.sync();
    expect(polls).toEqual([304, 200]);
    await third.close();
  });

  it("still undoes a grant that expired before the clinic acknowledged it", async () => {
    const { wallet, net, polls } = await linkedPatient("Ada Grant");
    net.grantsBlocked = true;
    const id = await wallet
      .share(
        ORG,
        { categories: ["conditions"], includeSensitive: [], durationDays: 1 },
        { code: "continuity-of-care", text: "Visit" },
      )
      .catch(() => wallet.grants()[0]?.grant.body.id as string);
    const held = () => wallet.grants().some((g) => g.grant.body.id === id);
    expect(held()).toBe(true);
    // Its checkpoint is seconds old when the grant expires, so only the unapplied grant asks for a new one.
    t.clock.advance(DAY_MS - 5000);
    await wallet.sync().catch(() => undefined);
    expect(held()).toBe(true);
    t.clock.advance(10_000);
    await wallet.sync().catch(() => undefined);
    expect(polls.at(-1)).toBe(200);
    expect(held()).toBe(false);
    await wallet.close();
  });
});
