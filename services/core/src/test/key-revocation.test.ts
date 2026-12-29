import { type KeyId, OrganizationId, type PublicKey, relinkCodeNamesKey, type Subject } from "@glanis/domain";
import { makeMemoryWalletBackend, PatientWallet } from "@glanis/patient-core";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { listAudit } from "../repos/audit";
import { orgRead } from "../services/context";
import { replaceRevokedOrganizationKey, revokeOrganizationKey, rotateOrganizationKey } from "../services/org-keys";
import { conn, openMemoryWallet, signRecord, startTestNode, type TestNode } from "./testing";

/** A clinic revokes its signing key; its patients restore trust with a re-link code. */

let t: TestNode;
beforeEach(async () => {
  t = await startTestNode();
});
afterEach(() => t.close());

const ORG = OrganizationId.make("org-northside");
const northside = () => t.clinician("dev-brandt");
const newWallet = () => openMemoryWallet({ now: () => t.clock.now(), fetch: t.fetch });
const rotate = () => t.node.runEffect(rotateOrganizationKey(ORG));
const revoke = (keyId: KeyId) => t.node.runEffect(revokeOrganizationKey(ORG, keyId));
const replace = () => t.node.runEffect(replaceRevokedOrganizationKey(ORG));
const relinkCode = async (subject: Subject) =>
  (await northside().clinician.issueRelinkCode({ params: { subject } })).code;
const record = async (subject: Subject, title: string) =>
  (await signRecord(northside().clinician, subject, { category: "allergies", content: { title } })).header.body
    .versionId;
const heldIds = (wallet: PatientWallet) => wallet.records().map((r) => r.version.header.body.versionId);

interface Directory {
  keys: { keyId: string; status: string; revokedAt: string | null }[];
  rotations: unknown[];
}

/** Lets a test rewrite what the server at the clinic's address answers. */
const tamperingFetch =
  (edit: { ticketKey?: PublicKey; directory?: (d: Directory) => Directory; dropRelink?: boolean }): typeof fetch =>
  async (input, init) => {
    const { url } = new Request(input, init);
    const res = await t.fetch(input, init);
    if (edit.dropRelink && url.endsWith("/relinks")) throw new Error("Answer lost");
    if (edit.ticketKey && url.endsWith("/relinks/redeem")) {
      const ticket = (await res.json()) as { organization: object };
      return Response.json({ ...ticket, organization: { ...ticket.organization, publicKey: edit.ticketKey } });
    }
    if (edit.directory && url.endsWith("/keys")) return Response.json(edit.directory((await res.json()) as Directory));
    return res;
  };

/** A linked wallet that holds one record signed by the clinic's first key, K1. */
async function linkedPatient() {
  const edit: Parameters<typeof tamperingFetch>[0] = {};
  const wallet = await PatientWallet.open(
    makeMemoryWalletBackend({ crypto: t.node.crypto, now: () => t.clock.now() }),
    { crypto: t.node.crypto, now: () => t.clock.now(), fetch: tamperingFetch(edit) },
  );
  const { subject } = await northside().clinician.registerPatient({
    payload: { displayName: "Sam Ortiz", birthDate: "1975-02-01" },
  });
  const heldRecord = await record(subject, "Latex allergy");
  await wallet.link(t.url, (await northside().clinician.issueLinkCode({ params: { subject } })).code);
  expect(heldIds(wallet)).toEqual([heldRecord]);
  const k1 = t.node.crypto.keyIdOf(conn(wallet, ORG).organizationKey);
  return { wallet, subject, heldRecord, k1, edit };
}

const expectWorkingSync = async (wallet: PatientWallet, subject: Subject) => {
  const id = await record(subject, "Penicillin allergy");
  await wallet.sync();
  expect(heldIds(wallet)).toContain(id);
};

describe("re-link after a clinic key change", () => {
  it("keeps working through a rotation, and re-links on the same or an empty wallet", async () => {
    const { wallet, subject, heldRecord } = await linkedPatient();
    const pinned = conn(wallet, ORG).organizationKey;
    await rotate();
    await wallet.sync();
    await wallet.relink(t.url, await relinkCode(subject));
    expect(conn(wallet, ORG).organizationKey).toBe(pinned);
    await expectWorkingSync(wallet, subject);

    const phone = await newWallet();
    await phone.relink(t.url, await relinkCode(subject));
    expect(heldIds(phone)).toContain(heldRecord);
    await expectWorkingSync(phone, subject);
  });

  it.each(["rotated, then the old key revoked", "active key revoked, then replaced"])(
    "restores trust with a re-link code: %s",
    async (order) => {
      const { wallet, subject, heldRecord, k1 } = await linkedPatient();
      let newKey: { keyId: KeyId; publicKey: PublicKey };
      if (order.startsWith("rotated")) {
        newKey = (await rotate()).newKey;
        await revoke(k1);
      } else {
        await revoke(k1);
        await expect(relinkCode(subject)).rejects.toMatchObject({ status: 409 });
        newKey = await replace();
      }

      await expect(wallet.sync()).rejects.toThrow(/changed its security key. Ask the clinic for a re-link code/);
      expect(wallet.clinicKeyRevoked(ORG)).toBe(true);

      // Typed as the clinician reads it out: grouped, in lower case.
      const code = await relinkCode(subject);
      await wallet.relink(t.url, code.toLowerCase().replace(/.{5}(?!$)/g, "$&-"));
      const after = conn(wallet, ORG);
      expect(after.organizationKey).toBe(newKey.publicKey);
      expect(after.revokedOrgKeys).toEqual([k1]);
      expect(wallet.clinicKeyRevoked(ORG)).toBe(false);
      expect(heldIds(wallet)).toContain(heldRecord);
      await expectWorkingSync(wallet, subject);

      const phone = await newWallet();
      await phone.relink(t.url, await relinkCode(subject));
      await expectWorkingSync(phone, subject);
      // A signature by the revoked key stays refused.
      expect(heldIds(phone)).not.toContain(heldRecord);
      expect(phone.organizationKeys(ORG).map((k) => k.keyId)).toEqual([newKey.keyId]);
    },
  );

  it("keeps trusting the pinned key when a later key is the one revoked", async () => {
    const { wallet, subject, k1 } = await linkedPatient();
    const unread = await record(subject, "Signed by K1, not synced yet");
    const { newKey: k2 } = await rotate();
    await revoke(k2.keyId);
    const k3 = await replace();
    await wallet.relink(t.url, await relinkCode(subject));
    expect(wallet.organizationKeys(ORG).map((k) => [k.keyId, k.status])).toEqual([
      [k1, "retired"],
      [k3.keyId, "active"],
    ]);
    expect(heldIds(wallet)).toContain(unread);
    // A later refresh of the directory follows the new pin and keeps K1.
    t.clock.advance(2 * 60 * 60 * 1000);
    await rotate();
    await expectWorkingSync(wallet, subject);
    expect(wallet.organizationKeys(ORG).map((k) => k.keyId)).toHaveLength(3);
  });

  it("carries consent over: accepted grants, and a revocation the clinic has not received", async () => {
    const { wallet, subject, k1 } = await linkedPatient();
    // Another clinic's records are what the grants share with this one.
    const harbor = t.clinician("dev-okafor").clinician;
    const h = await harbor.registerPatient({ payload: { displayName: "Sam Ortiz", birthDate: "1975-02-01" } });
    await signRecord(harbor, h.subject, { category: "conditions", content: { title: "Asthma" } });
    await signRecord(harbor, h.subject, { category: "medications", content: { title: "Metformin" } });
    await wallet.link(t.url, (await harbor.issueLinkCode({ params: { subject: h.subject } })).code);
    await wallet.sync();
    const approve = async (category: "conditions" | "medications") => {
      const r = await northside().clinician.createAccessRequest({
        params: { subject },
        payload: {
          categories: [category],
          sensitivityScopes: [],
          purpose: { code: "continuity-of-care", text: "Admission" },
          requestedDurationDays: 30,
        },
      });
      await wallet.sync();
      return wallet.approve(r.id, { categories: [category], includeSensitive: [], durationDays: 30 });
    };
    const keptGrant = await approve("conditions");
    const revokedGrant = await approve("medications");
    await wallet.sync();
    const online = t.fetch;
    t.fetch = () => Promise.reject(new Error("Offline"));
    expect((await wallet.revoke(revokedGrant)).applied).toBe(false);
    t.fetch = online;

    await revoke(k1);
    await replace();
    await wallet.relink(t.url, await relinkCode(subject));
    const status = async () => {
      const { grants } = await northside().clinician.chart({ params: { subject } });
      return Object.fromEntries(grants.map((g) => [g.id, g.status]));
    };
    expect(await status()).toMatchObject({ [keptGrant]: "active", [revokedGrant]: "revoked" });
    expect(wallet.grants().find((g) => g.grant.body.id === keptGrant)?.status).toBe("active");
  });

  it("finishes a re-link to a replacement key whose answer was lost", async () => {
    const { wallet, subject, k1, edit } = await linkedPatient();
    await revoke(k1);
    const k2 = await replace();
    const code = await relinkCode(subject);
    edit.dropRelink = true;
    await expect(wallet.relink(t.url, code)).rejects.toThrow("Answer lost");
    // Nothing is adopted before the clinic's answer verifies.
    expect(t.node.crypto.keyIdOf(conn(wallet, ORG).organizationKey)).toBe(k1);
    edit.dropRelink = false;
    await wallet.relink(t.url, code);
    expect(conn(wallet, ORG)).toMatchObject({ organizationKey: k2.publicKey, linkGeneration: 2 });
    await expectWorkingSync(wallet, subject);
  });

  it("refuses a key the code does not name, on a linked and on an empty wallet", async () => {
    const { wallet, subject, k1, edit } = await linkedPatient();
    await revoke(k1);
    await replace();
    const pinned = conn(wallet, ORG).organizationKey;
    const attacker = t.node.crypto.generateSigningKeyPair().publicKey;
    edit.ticketKey = attacker;
    const code = await relinkCode(subject);
    await expect(wallet.relink(t.url, code)).rejects.toThrow(/does not match the key/);
    expect(conn(wallet, ORG)).toMatchObject({ organizationKey: pinned, linkGeneration: 1 });

    const phone = await openMemoryWallet({ now: () => t.clock.now(), fetch: tamperingFetch(edit) });
    await expect(phone.relink(t.url, code)).rejects.toThrow(/does not match the key/);

    // The code was not consumed: the real clinic's key is still accepted.
    delete edit.ticketKey;
    await wallet.relink(t.url, code);
    await expectWorkingSync(wallet, subject);
  });

  it("refuses to replace the pinned key when no key was revoked, even with a matching code", async () => {
    const { wallet, subject, k1, edit } = await linkedPatient();
    await revoke(k1);
    const k2 = await replace();
    edit.directory = (d) => ({
      ...d,
      keys: d.keys.map((k) => (k.status === "revoked" ? { ...k, status: "retired", revokedAt: null } : k)),
    });
    const code = await relinkCode(subject);
    expect(relinkCodeNamesKey(t.node.crypto, code, ORG, k2.publicKey)).toBe(true);
    await expect(wallet.relink(t.url, code)).rejects.toThrow(/does not chain to the key this wallet pinned/);
    expect(conn(wallet, ORG).linkGeneration).toBe(1);
  });
});

describe("replacing a revoked organization key", () => {
  it("creates a key no rotation introduces, and only when none is active", async () => {
    const { k1 } = await linkedPatient();
    await expect(replace()).rejects.toThrow(/rotate it instead/);
    await revoke(k1);
    const k2 = await replace();
    const dir = await t.client().public.organizationKeys({ params: { organizationId: ORG } });
    expect(dir.rotations).toEqual([]);
    expect(Object.fromEntries(dir.keys.map((k) => [k.keyId, k.status]))).toEqual({
      [k1]: "revoked",
      [k2.keyId]: "active",
    });
    const audit = await t.node.runEffect(orgRead(ORG, listAudit(ORG)));
    expect(audit.at(-1)).toMatchObject({ type: "org-key-replaced", details: { newKeyId: k2.keyId } });
    await expect(replace()).rejects.toThrow(/rotate it instead/);
  });
});
