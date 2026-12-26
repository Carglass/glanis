import { gunzipSync } from "node:zlib";
import type { Subject } from "@glanis/domain";
import { PatientWallet } from "@glanis/patient-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMemoryWallet, startTestNode, type TestNode } from "./testing";

/**
 * A clinic registers a second chart instead of re-linking the first, so it refuses the records the
 * first chart already holds. Background sync must not upload them again every 15 seconds.
 */

let t: TestNode;
/** Version ids of each `POST /v1/deliveries`, in order. */
let uploads: string[][];
/** Runs once, while the next delivery is on its way. */
let duringDelivery: (() => void) | undefined;
beforeEach(async () => {
  t = await startTestNode();
  uploads = [];
  duringDelivery = undefined;
});
afterEach(() => t.close());

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const NORTHSIDE = "org-northside";
const purpose = { code: "continuity-of-care", text: "Admission" } as const;
const choices = { categories: ["allergies" as const], includeSensitive: [], durationDays: 30 };
const harbor = () => t.clinician("dev-okafor").clinician;
const northside = () => t.clinician("dev-brandt").clinician;

const fetch: typeof globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  if (new URL(request.url).pathname === "/v1/deliveries") {
    const bytes = new Uint8Array(await request.clone().arrayBuffer());
    const json = request.headers.get("content-encoding") === "gzip" ? gunzipSync(bytes) : bytes;
    const body = JSON.parse(new TextDecoder().decode(json)) as {
      bundles: { version: { header: { body: { versionId: string } } } }[];
    };
    uploads.push(body.bundles.map((b) => b.version.header.body.versionId));
    duringDelivery?.();
    duringDelivery = undefined;
  }
  return t.fetch(request);
};
const newWallet = () => openMemoryWallet({ now: () => t.clock.now(), fetch });

async function sign(subject: Subject, title: string): Promise<string> {
  const draft = await harbor().createDraft({
    params: { subject },
    payload: { clientDraftId: globalThis.crypto.randomUUID(), category: "allergies", labels: [], content: { title } },
  });
  const signed = await harbor().signOffDraft({
    params: { draftId: draft.id },
    payload: { expectedRevision: draft.revision },
  });
  return signed.header.body.versionId;
}

/** A replaced phone, linked to a second Northside chart, whose first delivery was just refused. */
async function secondChart() {
  const details = { displayName: "Sam Ortiz", birthDate: "1975-02-01" };
  const a = await harbor().registerPatient({ payload: details });
  const first = await northside().registerPatient({ payload: details });
  const refused = await sign(a.subject, "Latex allergy");
  const lost = await newWallet();
  await lost.link(t.url, (await harbor().issueLinkCode({ params: { subject: a.subject } })).code);
  await lost.link(t.url, (await northside().issueLinkCode({ params: { subject: first.subject } })).code);
  await lost.share(NORTHSIDE, choices, purpose);
  expect(uploads).toEqual([[refused]]);
  await lost.close();

  const second = await northside().registerPatient({ payload: { ...details, confirmDistinct: true } });
  const wallet = await newWallet();
  await wallet.relink(t.url, (await harbor().issueRelinkCode({ params: { subject: a.subject } })).code);
  await wallet.link(t.url, (await northside().issueLinkCode({ params: { subject: second.subject } })).code);
  uploads = [];
  const grantId = await wallet.share(NORTHSIDE, choices, purpose);
  expect(uploads).toEqual([[refused]]);
  uploads = [];
  return { wallet, harborSubject: a.subject, northsideSubject: second.subject, refused, grantId };
}

const refusals = (wallet: PatientWallet) =>
  wallet.activity(NORTHSIDE).filter((e) => e.type === "delivery-rejected").length;

describe("records a clinic refused", () => {
  it("are not sent again by background sync for 5 minutes, then are", async () => {
    const { wallet, refused } = await secondChart();
    await wallet.sync();
    expect(refusals(wallet)).toBe(1);
    for (let i = 0; i < 19; i++) {
      t.clock.advance(15 * SECOND);
      await wallet.sync();
    }
    expect(uploads).toEqual([]);
    expect(refusals(wallet)).toBe(1);

    t.clock.advance(15 * SECOND);
    await wallet.sync();
    expect(uploads).toEqual([[refused]]);
    // The new refusal starts a new wait.
    t.clock.advance(15 * SECOND);
    await wallet.sync();
    expect(uploads).toHaveLength(1);
  });

  it("are sent at once when the patient syncs, delivers, re-links or signs a new grant", async () => {
    const { wallet, northsideSubject, refused, grantId } = await secondChart();
    await wallet.sync();
    expect(uploads).toEqual([]);

    wallet.retryRefused();
    await wallet.sync();
    expect(uploads).toEqual([[refused]]);

    uploads = [];
    const explicit = await wallet.deliver(grantId);
    expect(explicit.rejected).toEqual([{ versionId: refused, reasons: ["version-held-for-another-patient"] }]);
    expect(uploads).toEqual([[refused]]);

    uploads = [];
    const { code } = await northside().issueRelinkCode({ params: { subject: northsideSubject } });
    await wallet.relink(t.url, code);
    expect(uploads).toEqual([[refused]]);

    uploads = [];
    await wallet.share(NORTHSIDE, choices, purpose);
    expect(uploads).toEqual([[refused]]);
  });

  it("are sent again when the patient syncs while a refusal is still in flight", async () => {
    const { wallet, refused } = await secondChart();
    t.clock.advance(5 * MINUTE);
    duringDelivery = () => wallet.retryRefused();
    await wallet.sync();
    expect(uploads).toEqual([[refused]]);
    await wallet.sync();
    expect(uploads).toEqual([[refused], [refused]]);
  });

  it("are sent again after the clock is set back", async () => {
    const { wallet, refused } = await secondChart();
    // Only the phone's clock moves back: the clinic's stays right.
    let phoneOffset = 0;
    const phone = await PatientWallet.open(wallet.internals.services, {
      now: () => new Date(t.clock.now().getTime() + phoneOffset),
      fetch,
    });
    await phone.sync();
    await phone.sync();
    expect(uploads).toEqual([[refused]]);
    phoneOffset = -MINUTE;
    await phone.sync();
    expect(uploads).toEqual([[refused], [refused]]);
  });

  it("do not hold back a record the clinic accepts", async () => {
    const { wallet, harborSubject, refused, grantId } = await secondChart();
    const next = await sign(harborSubject, "Penicillin allergy");
    await wallet.sync();
    expect(uploads).toEqual([[next]]);

    // In one batch with a refused record, only the refused one stays pending.
    const last = await sign(harborSubject, "Peanut allergy");
    t.clock.advance(5 * MINUTE);
    await wallet.sync();
    expect(uploads[1]?.sort()).toEqual([refused, last].sort());
    await wallet.sync();
    expect(uploads).toHaveLength(2);
    expect(
      wallet
        .grants()
        .find((g) => g.grant.body.id === grantId)
        ?.delivered.sort(),
    ).toEqual([next, last].sort());
  });

  it("are sent again after the wallet is reopened", async () => {
    const { wallet, refused } = await secondChart();
    await wallet.sync();
    expect(uploads).toEqual([]);
    await wallet.close();
    const reopened = await PatientWallet.open(wallet.internals.services, { now: () => t.clock.now(), fetch });
    await reopened.sync();
    expect(uploads).toEqual([[refused]]);
  });
});
