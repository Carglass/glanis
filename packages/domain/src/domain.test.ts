import { describe, expect, it } from "vitest";
import {
  type AuditEvent,
  appendAuditEvent,
  type CategoryId,
  canonicalize,
  canRead,
  contentHash,
  type DeliveryBundle,
  discoverableCategories,
  type EvaluationContext,
  evaluateGrant,
  findChainBreak,
  type Grant,
  generateKeyPair,
  hashCanonical,
  isSignedBy,
  isValidPublicKey,
  type KeyPair,
  labelsAtSignOff,
  manifestCategories,
  matchesCheckpoint,
  preselectedCategories,
  type RecordContent,
  type RecordVersion,
  type RecordVersionHeader,
  type SensitivityLabel,
  sign,
  TAXONOMY_VERSION,
  withheldWarnings,
} from "./index";

const NOW = "2026-06-01T12:00:00.000Z";

function world() {
  const orgA = generateKeyPair();
  const orgB = generateKeyPair();
  const kA = generateKeyPair();
  const kB = generateKeyPair();
  const subjectA = "subj-a";
  const subjectB = "subj-b";
  const sourceLink = sign(
    {
      type: "link-statement" as const,
      organizationId: "org-a",
      subject: subjectA,
      patientKey: kA.publicKey,
      issuedAt: NOW,
    },
    orgA.secretKey,
  );
  const granteeLink = sign(
    {
      type: "link-statement" as const,
      organizationId: "org-b",
      subject: subjectB,
      patientKey: kB.publicKey,
      issuedAt: NOW,
    },
    orgB.secretKey,
  );
  const binding = sign(
    {
      type: "delivery-binding" as const,
      source: { organizationId: "org-a", subject: subjectA, patientKey: kA.publicKey },
      target: { organizationId: "org-b", subject: subjectB, patientKey: kB.publicKey },
      issuedAt: NOW,
    },
    kA.secretKey,
    kB.secretKey,
  );

  function version(
    over: Partial<RecordVersionHeader> = {},
    content: RecordContent = { title: "Penicillin allergy" },
    key: KeyPair = orgA,
  ): RecordVersion {
    const body: RecordVersionHeader = {
      type: "record-version",
      recordId: "rec-1",
      versionId: "ver-1",
      previousVersionId: null,
      organizationId: "org-a",
      nodeId: "node-1",
      subject: subjectA,
      author: { clinicianId: "dr-a", role: "physician" },
      authoredAt: NOW,
      signedOffAt: NOW,
      category: "allergies",
      labels: [],
      taxonomyVersion: TAXONOMY_VERSION,
      contentHash: contentHash(content),
      ...over,
    };
    return { header: sign(body, key.secretKey), content };
  }

  function bundle(v: RecordVersion = version(), extra: Partial<DeliveryBundle> = {}): DeliveryBundle {
    return { version: v, sourceLink, binding, labelAssertions: [], restrictions: [], ...extra };
  }

  function grant(over: Partial<Grant> = {}, key: KeyPair = kB) {
    const body: Grant = {
      type: "grant",
      id: "grant-1",
      patientRef: subjectB,
      grantee: { organizationId: "org-b" },
      categories: ["allergies"],
      taxonomyVersion: TAXONOMY_VERSION,
      includeSensitive: [],
      purpose: { code: "continuity-of-care", text: "Follow-up" },
      issuedAt: NOW,
      expiresAt: "2026-07-01T00:00:00.000Z",
      ...over,
    };
    return sign(body, key.secretKey);
  }

  function ctx(over: Partial<EvaluationContext> = {}): EvaluationContext {
    return {
      now: NOW,
      organizationKeys: { "org-a": orgA.publicKey, "org-b": orgB.publicKey },
      granteeLink,
      revocations: [],
      replacements: [],
      labelAssertions: [],
      restrictions: [],
      restrictionLifts: [],
      supersessions: [],
      statusAssertions: [],
      retractedRecordIds: new Set(),
      knownVersions: [],
      ...over,
    };
  }

  return { orgA, orgB, kA, kB, subjectA, subjectB, sourceLink, granteeLink, binding, version, bundle, grant, ctx };
}

describe("canonical serialization", () => {
  it("sorts keys recursively and omits undefined", () => {
    expect(canonicalize({ b: 1, a: { d: [1, "x"], c: null }, z: undefined })).toBe(
      '{"a":{"c":null,"d":[1,"x"]},"b":1}',
    );
  });
  it("is pinned: hashes must never change across implementations", () => {
    expect(hashCanonical({ type: "x", n: 1, s: "é" })).toBe(
      "03f14a3bcd25e92450ca446b2b2fec6e9287e66284392283c500aaac8917a854",
    );
  });
  it("rejects values JSON would silently coerce", () => {
    expect(() => canonicalize({ n: Number.NaN })).toThrow();
    expect(() => canonicalize([undefined])).toThrow();
    expect(() => canonicalize({ d: new Date() })).toThrow();
  });
});

describe("signatures", () => {
  it("verifies, and fails on tampering or the wrong key", () => {
    const k = generateKeyPair();
    const other = generateKeyPair();
    const signed = sign({ type: "t", v: 1 }, k.secretKey);
    expect(isSignedBy(signed, k.publicKey)).toBe(true);
    expect(isSignedBy(signed, other.publicKey)).toBe(false);
    expect(isSignedBy({ ...signed, body: { type: "t", v: 2 } }, k.publicKey)).toBe(false);
  });
  it("finds a valid signature behind a decoy with the same key ID", () => {
    const k = generateKeyPair();
    const real = sign({ type: "t", v: 1 }, k.secretKey);
    const decoy = sign({ type: "t", v: 2 }, k.secretKey).signatures[0];
    expect(isSignedBy({ ...real, signatures: [decoy, ...real.signatures] } as typeof real, k.publicKey)).toBe(true);
  });
  it("refuses small-order and non-canonical public keys", () => {
    // The identity point: small order, so "signatures" would verify for any message.
    const identity = "01" + "00".repeat(31);
    expect(isValidPublicKey(identity)).toBe(false);
    expect(isValidPublicKey("zz".repeat(32))).toBe(false);
    expect(isValidPublicKey(generateKeyPair().publicKey)).toBe(true);
    const forged = { body: { type: "t" }, signatures: [{ keyId: identity, sig: identity + "00".repeat(32) }] };
    expect(isSignedBy(forged, identity)).toBe(false);
  });
  it("binds the object type, so a signature cannot be replayed as another type", () => {
    const k = generateKeyPair();
    const signed = sign({ type: "grant", v: 1 }, k.secretKey);
    expect(isSignedBy({ ...signed, body: { type: "revocation", v: 1 } }, k.publicKey)).toBe(false);
  });
});

describe("grantCovers", () => {
  it("covers a matching, authentic record", () => {
    const w = world();
    expect(evaluateGrant(w.grant(), w.bundle(), w.ctx(), "delivery")).toEqual({ covered: true, reasons: [] });
  });

  describe("rule 1: signatures and patient match", () => {
    it("rejects tampered content", () => {
      const w = world();
      const v = w.version();
      const tampered = { ...v, content: { title: "No known allergies" } };
      expect(evaluateGrant(w.grant(), w.bundle(tampered), w.ctx(), "delivery").reasons).toContain(
        "record-signature-invalid",
      );
    });
    it("rejects a record signed by another organization's key", () => {
      const w = world();
      const forged = w.version({}, undefined, w.orgB);
      expect(evaluateGrant(w.grant(), w.bundle(forged), w.ctx(), "delivery").reasons).toContain(
        "record-signature-invalid",
      );
    });
    it("rejects a grant not signed with K_B", () => {
      const w = world();
      expect(evaluateGrant(w.grant({}, w.kA), w.bundle(), w.ctx(), "delivery").reasons).toContain(
        "grant-signature-invalid",
      );
    });
    it("rejects a record about another patient (subject chain broken)", () => {
      const w = world();
      const otherPatient = w.version({ subject: "someone-else" });
      expect(evaluateGrant(w.grant(), w.bundle(otherPatient), w.ctx(), "delivery").reasons).toContain(
        "subject-chain-invalid",
      );
    });
    it("rejects a binding signed by only one of the two keys", () => {
      const w = world();
      const half = { ...w.binding, signatures: w.binding.signatures.slice(0, 1) };
      expect(evaluateGrant(w.grant(), w.bundle(undefined, { binding: half }), w.ctx(), "delivery").reasons).toContain(
        "subject-chain-invalid",
      );
    });
    it("rejects the grantee's own records", () => {
      const w = world();
      const own = w.version({ organizationId: "org-b" }, undefined, w.orgB);
      expect(evaluateGrant(w.grant(), w.bundle(own), w.ctx(), "delivery").reasons).toContain("own-record");
    });
  });

  describe("rule 2: still active", () => {
    it("stops at expiry", () => {
      const w = world();
      expect(evaluateGrant(w.grant(), w.bundle(), w.ctx({ now: "2026-07-01T00:00:00.000Z" }), "held").reasons).toEqual([
        "grant-expired",
      ]);
    });
    it("stops on a revocation signed with K_B, and ignores one signed with another key", () => {
      const w = world();
      const body = { type: "revocation" as const, grantId: "grant-1", patientRef: w.subjectB, issuedAt: NOW };
      expect(
        evaluateGrant(w.grant(), w.bundle(), w.ctx({ revocations: [sign(body, w.kB.secretKey)] }), "held").reasons,
      ).toEqual(["grant-revoked"]);
      expect(
        evaluateGrant(w.grant(), w.bundle(), w.ctx({ revocations: [sign(body, w.kA.secretKey)] }), "held").covered,
      ).toBe(true);
    });
    it("stops when replaced", () => {
      const w = world();
      const replacement = w.grant({ id: "grant-2", replaces: "grant-1" });
      expect(evaluateGrant(w.grant(), w.bundle(), w.ctx({ replacements: [replacement] }), "held").reasons).toEqual([
        "grant-replaced",
      ]);
    });
  });

  it("rule 3: requires the category", () => {
    const w = world();
    expect(evaluateGrant(w.grant({ categories: ["medications"] }), w.bundle(), w.ctx(), "delivery").reasons).toEqual([
      "category-not-granted",
    ]);
  });

  describe("rule 4: sensitivity", () => {
    it("requires an explicit opt-in for every clinician label", () => {
      const w = world();
      const labeled = w.version({ labels: ["mental-health"] });
      expect(evaluateGrant(w.grant(), w.bundle(labeled), w.ctx(), "delivery").reasons).toEqual([
        "sensitivity-not-granted",
      ]);
      expect(
        evaluateGrant(w.grant({ includeSensitive: ["mental-health"] }), w.bundle(labeled), w.ctx(), "delivery").covered,
      ).toBe(true);
    });
    it("applies late label assertions signed by the authoring organization", () => {
      const w = world();
      const assertion = sign(
        {
          type: "label-assertion" as const,
          organizationId: "org-a",
          recordId: "rec-1",
          versionId: "ver-1",
          labels: ["hiv-sti" as const],
          issuedAt: NOW,
        },
        w.orgA.secretKey,
      );
      expect(evaluateGrant(w.grant(), w.bundle(), w.ctx({ labelAssertions: [assertion] }), "held").reasons).toEqual([
        "sensitivity-not-granted",
      ]);
    });
    it("never covers patient-restricted, and counts only restrictions signed with K_B", () => {
      const w = world();
      const body = {
        type: "patient-restriction" as const,
        id: "r-1",
        organizationId: "org-b",
        patientRef: w.subjectB,
        recordId: "rec-1",
        labels: ["patient-restricted" as const],
        issuedAt: NOW,
      };
      const signedB = sign(body, w.kB.secretKey);
      expect(evaluateGrant(w.grant(), w.bundle(), w.ctx({ restrictions: [signedB] }), "held").reasons).toEqual([
        "patient-restricted",
      ]);
      const signedA = sign(body, w.kA.secretKey);
      expect(evaluateGrant(w.grant(), w.bundle(), w.ctx({ restrictions: [signedA] }), "held").covered).toBe(true);
      const lift = sign(
        {
          type: "restriction-lift" as const,
          restrictionId: "r-1",
          organizationId: "org-b",
          patientRef: w.subjectB,
          issuedAt: NOW,
        },
        w.kB.secretKey,
      );
      expect(
        evaluateGrant(w.grant(), w.bundle(), w.ctx({ restrictions: [signedB], restrictionLifts: [lift] }), "held")
          .covered,
      ).toBe(true);
    });
  });

  describe("rule 5: valid version (delivery only)", () => {
    it("does not deliver a superseded version, but keeps it covered when held", () => {
      const w = world();
      const supersession = sign(
        {
          type: "supersession" as const,
          organizationId: "org-a",
          recordId: "rec-1",
          versionId: "ver-1",
          issuedAt: NOW,
        },
        w.orgA.secretKey,
      );
      const c = w.ctx({ supersessions: [supersession] });
      expect(evaluateGrant(w.grant(), w.bundle(), c, "delivery").reasons).toEqual(["version-superseded"]);
      expect(evaluateGrant(w.grant(), w.bundle(), c, "held").covered).toBe(true);
    });
    it("treats a newer signed version pointing back as a supersession", () => {
      const w = world();
      const v2 = w.version({ versionId: "ver-2", previousVersionId: "ver-1" });
      expect(evaluateGrant(w.grant(), w.bundle(), w.ctx({ knownVersions: [v2] }), "delivery").reasons).toEqual([
        "version-superseded",
      ]);
    });
    it("does not deliver entered-in-error or retracted records", () => {
      const w = world();
      const eie = sign(
        {
          type: "status" as const,
          status: "entered-in-error" as const,
          organizationId: "org-a",
          recordId: "rec-1",
          versionId: "ver-1",
          issuedAt: NOW,
        },
        w.orgA.secretKey,
      );
      expect(evaluateGrant(w.grant(), w.bundle(), w.ctx({ statusAssertions: [eie] }), "delivery").reasons).toEqual([
        "version-entered-in-error",
      ]);
      expect(
        evaluateGrant(w.grant(), w.bundle(), w.ctx({ retractedRecordIds: new Set(["rec-1"]) }), "delivery").reasons,
      ).toEqual(["record-retracted"]);
    });
  });
});

describe("canRead", () => {
  it("requires care-team membership and honors a named clinician", () => {
    const w = world();
    const reader = { organizationId: "org-b", clinicianId: "dr-b" };
    expect(canRead(reader, ["dr-b"], w.grant(), w.bundle(), w.ctx())).toBe(true);
    expect(canRead(reader, ["dr-other"], w.grant(), w.bundle(), w.ctx())).toBe(false);
    expect(canRead({ ...reader, organizationId: "org-a" }, ["dr-b"], w.grant(), w.bundle(), w.ctx())).toBe(false);
    const narrowed = w.grant({ grantee: { organizationId: "org-b", clinicianId: "dr-c" } });
    expect(canRead(reader, ["dr-b", "dr-c"], narrowed, w.bundle(), w.ctx())).toBe(false);
  });
});

describe("discovery", () => {
  const held = (organizationId: string, category: CategoryId, labels: SensitivityLabel[] = []) => ({
    organizationId,
    category,
    labels,
  });

  it("hides encounters and fully-labeled categories; pregnancy is always hidden", () => {
    const records = [
      held("org-a", "allergies"),
      held("org-a", "encounters"),
      held("org-a", "pregnancy", labelsAtSignOff("pregnancy", [])),
      held("org-a", "conditions", ["mental-health"]),
    ];
    expect(manifestCategories(records, "org-b")).toEqual(["allergies"]);
    expect(discoverableCategories(records, "org-b").map((c) => c.category)).toEqual([
      "allergies",
      "conditions",
      "pregnancy",
      "encounters",
    ]);
  });

  it("lists only records authored elsewhere, and honors patient preferences", () => {
    const records = [held("org-a", "allergies"), held("org-b", "medications"), held("org-a", "encounters")];
    expect(manifestCategories(records, "org-b")).toEqual(["allergies"]);
    expect(manifestCategories(records, "org-b", { include: ["encounters"], exclude: ["allergies"] })).toEqual([
      "encounters",
    ]);
  });

  it("warns about withheld records and hidden pregnancy when medications are shared", () => {
    const records = [
      held("org-a", "medications", ["mental-health"]),
      held("org-a", "pregnancy", ["sexual-reproductive-health"]),
    ];
    const draft = { categories: ["medications" as const], includeSensitive: [], grantee: { organizationId: "org-b" } };
    expect(withheldWarnings(draft, records)).toEqual([
      { kind: "records-withheld", category: "medications", count: 1 },
      { kind: "category-not-shared", category: "pregnancy", because: "medications" },
    ]);
  });

  it("never pre-selects encounters", () => {
    expect(preselectedCategories(["allergies", "encounters"])).toEqual(["allergies"]);
  });
});

describe("audit chain", () => {
  function chain(n: number): AuditEvent[] {
    const events: AuditEvent[] = [];
    for (let i = 0; i < n; i++) {
      events.push(
        appendAuditEvent("org-a", events.at(-1) ?? null, {
          type: "record-accessed",
          at: NOW,
          actor: { kind: "clinician", id: "dr-a" },
          subject: "s",
          details: { i },
        }),
      );
    }
    return events;
  }

  it("verifies and detects rewriting", () => {
    const events = chain(3);
    expect(findChainBreak(events)).toBe(-1);
    const rewritten = events.map((e, i) => (i === 1 ? { ...e, details: { i: 99 } } : e));
    expect(findChainBreak(rewritten)).toBe(1);
  });

  it("checks a log against a signed checkpoint the patient kept", () => {
    const org = generateKeyPair();
    const events = chain(3);
    const last = events[2] as AuditEvent;
    const cp = sign(
      { type: "audit-checkpoint" as const, organizationId: "org-a", seq: last.seq, head: last.hash, at: NOW },
      org.secretKey,
    );
    expect(matchesCheckpoint(events, cp, org.publicKey)).toBe(true);
    // An operator rebuilds the log with event 2 removed: the chain re-verifies but the checkpoint does not match.
    const rebuilt: AuditEvent[] = [];
    for (const e of [events[0], events[2]] as AuditEvent[]) {
      rebuilt.push(appendAuditEvent("org-a", rebuilt.at(-1) ?? null, e));
    }
    rebuilt.push(appendAuditEvent("org-a", rebuilt.at(-1) ?? null, events[1] as AuditEvent));
    expect(findChainBreak(rebuilt)).toBe(-1);
    expect(matchesCheckpoint(rebuilt, cp, org.publicKey)).toBe(false);
  });
});
