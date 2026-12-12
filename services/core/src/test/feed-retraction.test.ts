import type { FeedEntry } from "@glanis/api-contract";
import { OrganizationId, type RecordId, type Subject } from "@glanis/domain";
import { makeMemoryWalletBackend, PatientWallet } from "@glanis/patient-core";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFeed } from "../repos/feed";
import { orgRead } from "../services/context";
import { openMemoryWallet, startTestNode, type TestNode } from "./testing";

const HARBOR = OrganizationId.make("org-harbor");

let t: TestNode;
beforeEach(async () => {
  t = await startTestNode();
});
afterEach(() => t.close());

const harbor = () => t.clinician("dev-okafor");
const northside = () => t.clinician("dev-brandt");

const recordIdsIn = (feed: readonly FeedEntry[]) =>
  feed.flatMap((f) => (f.kind === "record-version" ? [f.payload.header.body.recordId as string] : []));

/** A Harbor patient with signed allergy records; returns their record IDs by title. */
async function harborPatient(titles: readonly string[]) {
  const c = harbor().clinician;
  const p = await c.registerPatient({ payload: { displayName: "Sam Ortiz", birthDate: "1975-02-01" } });
  const records: Record<string, { recordId: RecordId; versionId: string }> = {};
  for (const title of titles) {
    const d = await c.createDraft({
      params: { subject: p.subject },
      payload: { clientDraftId: globalThis.crypto.randomUUID(), category: "allergies", labels: [], content: { title } },
    });
    const v = await c.signOffDraft({ params: { draftId: d.id }, payload: { expectedRevision: d.revision } });
    records[title] = { recordId: v.header.body.recordId, versionId: v.header.body.versionId };
  }
  return { subject: p.subject as Subject, records };
}

const retractWrongPatient = (recordId: RecordId) =>
  harbor().encounters.retractRecord({
    params: { recordId },
    payload: { status: "retracted-wrong-patient", reason: "filed on wrong chart" },
  });

const feedOf = (subject: string, after = 0, limit?: number) =>
  t.node.runEffect(orgRead(HARBOR, readFeed(HARBOR, subject, after, limit)));

describe("wrong-patient retractions in the device feed", () => {
  it("withholds every version of a retracted record while keeping the signed notice and paging", async () => {
    const { subject, records } = await harborPatient(["Latex", "Peanut", "Shellfish"]);
    const latex = records.Latex?.recordId as RecordId;
    const shellfish = records.Shellfish?.recordId as RecordId;
    await retractWrongPatient(latex);
    await retractWrongPatient(shellfish);

    const full = await feedOf(subject);
    expect(recordIdsIn(full)).toEqual([records.Peanut?.recordId]);
    expect(
      full
        .filter((f) => f.kind === "status-assertion")
        .map((f) => f.kind === "status-assertion" && f.payload.body.recordId),
    ).toEqual([latex, shellfish]);

    // Suppression happens before the page limit: one-entry pages walk the same sequence with no gaps or stalls.
    const walked: FeedEntry[] = [];
    for (let after = 0; ; ) {
      const page = await feedOf(subject, after, 1);
      if (page.length === 0) break;
      expect(page).toHaveLength(1);
      walked.push(...page);
      after = page.at(-1)?.seq ?? after;
    }
    expect(walked.map((f) => f.seq)).toEqual(full.map((f) => f.seq));
  });

  it("never sends the misfiled body to a device that first syncs after the retraction", async () => {
    const { subject, records } = await harborPatient(["Latex", "Peanut"]);
    await retractWrongPatient(records.Latex?.recordId as RecordId);
    const fed: FeedEntry[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const res = await t.fetch(input, init);
      if (res.status === 200 && new URL(new Request(input, init).url).pathname.endsWith("/feed")) {
        fed.push(...((await res.clone().json()) as { entries: FeedEntry[] }).entries);
      }
      return res;
    };
    const wallet = await openMemoryWallet({ now: () => t.clock.now(), fetch });
    await wallet.link(t.url, (await harbor().clinician.issueLinkCode({ params: { subject } })).code);
    await wallet.sync();
    expect(recordIdsIn(fed)).toEqual([records.Peanut?.recordId]);
    expect(fed.some((f) => f.kind === "status-assertion")).toBe(true);
    expect(wallet.records().map((r) => r.version.header.body.recordId)).toEqual([records.Peanut?.recordId]);
    const last = (await feedOf(subject)).at(-1)?.seq;
    expect(wallet.snapshot.cursors[HARBOR]?.cursor).toBe(last);
  });
});

describe("wallet sync and delivery races", () => {
  it("finishes publishing a clinic's manifest before issuing its replacement", async () => {
    const { subject } = await harborPatient(["Latex"]);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sending = new Promise<void>((resolve) => {
      started = resolve;
    });
    let puts = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (new URL(new Request(input, init).url).pathname.endsWith("/manifest") && ++puts === 1) {
        started();
        await gate;
      }
      return t.fetch(input, init);
    };
    const wallet = await openMemoryWallet({ now: () => t.clock.now(), fetch });
    const linking = wallet.link(t.url, (await harbor().clinician.issueLinkCode({ params: { subject } })).code);
    await sending;
    const manifest = () => wallet.snapshot.connections[HARBOR]?.manifest;
    const first = manifest()?.issuedAt;
    const changing = wallet.setDiscoveryPreferences(HARBOR, { include: [], exclude: ["allergies"] });
    // Queue a write behind the preference flush so its refresh has started before we inspect the in-flight row.
    await wallet.updateMeta({});
    const inFlight = manifest()?.issuedAt;
    release();
    await Promise.all([linking, changing]);
    expect(inFlight).toBe(first);
    expect(puts).toBe(2);
    expect(manifest()?.issuedAt).not.toBe(first);
    expect(manifest()?.acknowledged).toBe(true);
  });

  it("does not let an older pull restore a retracted record or move the cursor back", async () => {
    const { subject, records } = await harborPatient(["Latex"]);
    let hold: Promise<void> | null = null;
    let release!: () => void;
    let held!: () => void;
    const heldNow = new Promise<void>((r) => {
      held = r;
    });
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const res = await t.fetch(input, init);
      if (hold && new URL(new Request(input, init).url).pathname.endsWith("/feed")) {
        const gate = hold;
        hold = null;
        held();
        await gate;
      }
      return res;
    };
    const wallet = await openMemoryWallet({ now: () => t.clock.now(), fetch });
    hold = new Promise<void>((r) => {
      release = r;
    });
    // Linking syncs: its first feed page (with the record, before the retraction) is held back.
    const linking = wallet.link(t.url, (await harbor().clinician.issueLinkCode({ params: { subject } })).code);
    await heldNow;
    await retractWrongPatient(records.Latex?.recordId as RecordId);
    const retractedThrough = (await feedOf(subject)).at(-1)?.seq ?? 0;
    const newer = wallet.sync();
    release();
    await linking;
    await newer;
    expect(wallet.records()).toEqual([]);
    expect(wallet.snapshot.cursors[HARBOR]?.cursor).toBeGreaterThanOrEqual(retractedThrough);
  });

  it.each(["offline", "tampered"])(
    "defers approval and sync deliveries when the source feed is %s",
    async (failure) => {
      const { subject, records } = await harborPatient(["Latex", "Peanut"]);
      let failedToken = "";
      let keyReads = 0;
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const req = new Request(input, init);
        if (
          failedToken &&
          req.headers.get("authorization") === `Bearer ${failedToken}` &&
          new URL(req.url).pathname.endsWith("/feed")
        ) {
          if (failure === "offline") return new Response(null, { status: 503 });
          const res = await t.fetch(input, init);
          const page = (await res.json()) as { entries: FeedEntry[] };
          const forged = page.entries.map((entry) =>
            entry.kind === "status-assertion"
              ? { ...entry, payload: { ...entry.payload, body: { ...entry.payload.body, recordId: "forged" } } }
              : entry,
          );
          return Response.json({ ...page, entries: forged });
        }
        if (failedToken && new URL(req.url).pathname.endsWith("/org-harbor/keys")) keyReads++;
        return t.fetch(input, init);
      };
      const wallet = await openMemoryWallet({ now: () => t.clock.now(), fetch });
      const source = await wallet.link(t.url, (await harbor().clinician.issueLinkCode({ params: { subject } })).code);
      const b = await northside().clinician.registerPatient({
        payload: { displayName: "Test Patient", birthDate: "1980-01-05" },
      });
      await wallet.link(t.url, (await northside().clinician.issueLinkCode({ params: { subject: b.subject } })).code);
      const request = await northside().clinician.createAccessRequest({
        params: { subject: b.subject },
        payload: {
          categories: ["allergies"],
          sensitivityScopes: [],
          purpose: { code: "continuity-of-care", text: "Follow up" },
          requestedDurationDays: 30,
        },
      });
      await wallet.sync();
      await retractWrongPatient(records.Latex?.recordId as RecordId);
      if (!source.deviceToken) throw new Error("Missing test credential");
      const cursor = wallet.snapshot.cursors[HARBOR]?.cursor;
      failedToken = source.deviceToken;
      const id = await wallet.approve(request.id, {
        categories: ["allergies"],
        includeSensitive: [],
        durationDays: 30,
      });
      expect(wallet.snapshot.grants[id]?.delivered).toEqual([]);
      await expect(wallet.sync()).rejects.toThrow(failure === "tampered" ? /Status assertion/ : undefined);
      if (failure === "tampered") expect(keyReads).toBe(2);
      expect(wallet.snapshot.cursors[HARBOR]?.cursor).toBe(cursor);
      expect(wallet.snapshot.grants[id]?.delivered).toEqual([]);
      failedToken = "";
      await wallet.sync();
      expect(wallet.snapshot.grants[id]?.delivered).toEqual([records.Peanut?.versionId]);
    },
  );

  it("drops a version retracted between selection and sending from the delivery", async () => {
    const backend = makeMemoryWalletBackend();
    let pause!: () => void;
    let gate: Promise<void> | null = null;
    const repo = {
      load: backend.repo.load,
      commit: (changes: Parameters<typeof backend.repo.commit>[0]) =>
        Effect.flatMap(
          Effect.promise(async () => {
            if (gate && changes.some((c) => c.table === "bindings")) {
              pause();
              const g = gate;
              gate = null;
              await g;
            }
          }),
          () => backend.repo.commit(changes),
        ),
    };
    // Hold sync's recipient pull so it cannot deliver on approval's behalf.
    let recipientToken: string | undefined;
    let releaseSync!: () => void;
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (
        recipientToken &&
        request.headers.get("authorization") === `Bearer ${recipientToken}` &&
        new URL(request.url).pathname.endsWith("/feed")
      )
        await syncGate;
      return t.fetch(input, init);
    };
    const wallet = await PatientWallet.open(
      { repo, vault: backend.vault, attachments: backend.attachments },
      { now: () => t.clock.now(), fetch },
    );
    const { subject, records } = await harborPatient(["Latex", "Peanut"]);
    await wallet.link(t.url, (await harbor().clinician.issueLinkCode({ params: { subject } })).code);
    const b = await northside().clinician.registerPatient({
      payload: { displayName: "Sam Ortiz", birthDate: "1975-02-01" },
    });
    const recipient = await wallet.link(
      t.url,
      (await northside().clinician.issueLinkCode({ params: { subject: b.subject } })).code,
    );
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
    expect(wallet.records()).toHaveLength(2);

    // Pause the delivery's first write (its new binding), after it selected both versions.
    let resume!: () => void;
    const paused = new Promise<void>((started) => {
      pause = () => started();
    });
    gate = new Promise<void>((r) => {
      resume = r;
    });
    const approving = wallet.approve(r.id, { categories: ["allergies"], includeSensitive: [], durationDays: 30 });
    let syncing: Promise<void> | undefined;
    try {
      await paused;
      await retractWrongPatient(records.Latex?.recordId as RecordId);
      if (!recipient.deviceToken) throw new Error("Missing test credential");
      recipientToken = recipient.deviceToken;
      syncing = wallet.sync();
      for (let i = 0; i < 200 && wallet.records().length !== 1; i++) await new Promise((r) => setTimeout(r, 10));
      expect(wallet.records().map((x) => x.version.header.body.recordId)).toEqual([records.Peanut?.recordId]);
      resume();
      const grantId = await approving;
      expect(wallet.snapshot.grants[grantId]?.delivered).toEqual([records.Peanut?.versionId]);
    } finally {
      resume();
      releaseSync();
      await Promise.all([approving, syncing]);
    }
  });
});
