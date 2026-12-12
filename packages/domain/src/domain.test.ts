import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { NOW, ORG_A, ORG_B, RECORD_1, VERSION_1, world } from "../conformance/world";
import {
  AES_256_GCM,
  type AuditEvent,
  appendAuditEvent,
  base64urlDecode,
  type CategoryId,
  ClinicianId,
  CryptoError,
  canonicalize,
  canRead,
  digest,
  discoverableCategories,
  evaluateGrant,
  findChainBreak,
  GENESIS_HASH,
  Grant,
  hashCanonical,
  ISO_DATE_TIME_PATTERN,
  IsoDate,
  IsoDateTime,
  isSignedBy,
  isValidPublicKey,
  LruSet,
  labelsAtSignOff,
  makeCrypto,
  makeCryptoNoble,
  manifestCategories,
  matchesCheckpoint,
  nobleBackend,
  OrganizationId,
  parseJson,
  preselectedCategories,
  RecordId,
  type SensitivityLabel,
  Signature,
  type Signature as SignatureValue,
  Signed,
  Subject,
  sign,
  utf8Encode,
  VersionId,
  withheldWarnings,
} from "./index";

const crypto = makeCryptoNoble();

// Keep the mobile package independent of Node ambient types.
declare const Buffer: { alloc(size: number, fill: number): Uint8Array };

it("owns its ML-KEM seed even when the caller clears a Node Buffer", () => {
  const seed = Buffer.alloc(64, 42);
  const pair = crypto.generateKemKeyPair(seed);
  seed.fill(0);
  expect(pair.seed).toEqual(new Uint8Array(64).fill(42));
  const { ciphertext, sharedSecret } = crypto.encapsulate(pair.publicKey);
  expect(crypto.decapsulate(pair.seed, ciphertext)).toEqual(sharedSecret);
});

describe("canonical serialization (RFC 8785, I-JSON)", () => {
  it("sorts keys recursively and omits undefined", () => {
    expect(canonicalize({ b: 1, a: { d: [1, "x"], c: null }, z: undefined })).toBe(
      '{"a":{"c":null,"d":[1,"x"]},"b":1}',
    );
  });
  it("is pinned: hashes must never change across implementations", () => {
    expect(hashCanonical(crypto, { type: "x", n: 1, s: "é" })).toBe(
      "UONNXJ-r_eer_ncTOVyPRs43ccrvRg3F6A3cNmbsn9_ObylDrLWyyw4mQyHFGxYJ",
    );
  });
  it("rejects values JSON would silently coerce", () => {
    expect(() => canonicalize({ n: Number.NaN })).toThrow();
    expect(() => canonicalize([undefined])).toThrow();
    expect(() => canonicalize({ d: new Date() })).toThrow();
    expect(() => canonicalize({ n: 10n })).toThrow();
  });
  it("rejects lone surrogates, noncharacters, U+0000 and unsafe integers instead of repairing them", () => {
    const reason = (v: unknown) => {
      try {
        canonicalize(v);
        return "accepted";
      } catch (e) {
        return (e as { reason?: string }).reason;
      }
    };
    expect(reason({ s: String.fromCharCode(0xd800) })).toBe("lone-surrogate");
    expect(reason({ [String.fromCharCode(0xdc00)]: 1 })).toBe("lone-surrogate");
    expect(reason({ s: String.fromCharCode(0xfffe) })).toBe("noncharacter");
    expect(reason({ s: `a${String.fromCharCode(0)}` })).toBe("nul");
    expect(reason({ n: 2 ** 53 })).toBe("unsafe-integer");
    expect(reason({ n: 2 ** 53 - 1, d: 1.1, e: 1e-7 })).toBe("accepted");
  });
  it("parses strictly: duplicate names, invalid UTF-8 and __proto__ members", () => {
    expect(() => parseJson('{"a":1,"a":2}')).toThrow(/duplicate/);
    expect(() => parseJson(new Uint8Array([0x22, 0xc0, 0xaf, 0x22]))).toThrow(/utf8/);
    const parsed = parseJson('{"__proto__":{"x":1}}') as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(canonicalize(parsed)).toBe('{"__proto__":{"x":1}}');
    expect(parseJson(utf8Encode(' {"b":[1.10,true],"a":"é"} '))).toEqual({ a: "é", b: [1.1, true] });
  });
});

describe("encodings", () => {
  it("decodes base64url strictly", () => {
    expect(base64urlDecode("Zm9v")).toEqual(utf8Encode("foo"));
    expect(() => base64urlDecode("Zg==")).toThrow();
    expect(() => base64urlDecode("Zh")).toThrow();
    expect(() => base64urlDecode("Zm9+")).toThrow();
  });
  it("never encodes a lone surrogate as U+FFFD", () => {
    expect(() => utf8Encode(String.fromCharCode(0xd800))).toThrow();
  });
});

describe("Crypto service (noble)", () => {
  it("uses 48-byte SHA-384 digests and full-length key IDs", () => {
    const k = crypto.generateSigningKeyPair();
    expect(crypto.keyIdOf(k.publicKey)).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(digest(crypto, utf8Encode("abc"))).toHaveLength(64);
    expect(base64urlDecode(GENESIS_HASH)).toEqual(new Uint8Array(48));
  });
  it("fails AES-256-GCM opening with a typed CryptoError", () => {
    const key = crypto.randomBytes(AES_256_GCM.keyLength);
    const nonce = crypto.randomBytes(AES_256_GCM.nonceLength);
    const sealed = crypto.aeadEncrypt(key, nonce, utf8Encode("x"), utf8Encode("aad"));
    expect(crypto.aeadDecrypt(key, nonce, sealed, utf8Encode("aad"))).toEqual(utf8Encode("x"));
    expect(() => crypto.aeadDecrypt(key, nonce, sealed, utf8Encode("other"))).toThrow(CryptoError);
  });
  it("caches only successful verifications, so invalid signatures cannot thrash the cache", () => {
    const cache = new LruSet(2);
    cache.add("a");
    cache.add("b");
    expect(cache.has("a")).toBe(true);
    cache.add("c");
    expect([cache.has("a"), cache.has("b"), cache.has("c")]).toEqual([true, false, true]);

    let verifications = 0;
    const counting = makeCrypto(
      {
        ...nobleBackend,
        mlDsa87Verify: (...args) => {
          verifications++;
          return nobleBackend.mlDsa87Verify(...args);
        },
      },
      { verifyCacheSize: 4 },
    );
    const k = counting.generateSigningKeyPair();
    const signed = sign(counting, { type: "t", v: 1 }, k.seed);
    expect(isSignedBy(counting, signed, k.publicKey)).toBe(true);
    expect(verifications).toBe(1);
    // A flood of invalid signatures by the same key ID: each one is verified, none is remembered…
    for (let i = 0; i < 6; i++) {
      const forged = {
        ...signed,
        signatures: [
          {
            ...(signed.signatures[0] as SignatureValue),
            sig: (sign(counting, { type: "t", v: i + 2 }, k.seed).signatures[0] as SignatureValue).sig,
          },
        ],
      };
      expect(isSignedBy(counting, forged, k.publicKey)).toBe(false);
      expect(isSignedBy(counting, forged, k.publicKey)).toBe(false);
    }
    expect(verifications).toBe(13);
    // …and the valid one is still cached: verifying it again costs nothing.
    expect(isSignedBy(counting, signed, k.publicKey)).toBe(true);
    expect(verifications).toBe(13);
  });
});

describe("domain schemas", () => {
  it("decode wire objects into branded types and reject extra members", () => {
    const w = world(crypto);
    const decode = Schema.decodeUnknownExit(Signed(Grant), { onExcessProperty: "error" });
    expect(Exit.isSuccess(decode(JSON.parse(JSON.stringify(w.grant()))))).toBe(true);
    expect(Exit.isSuccess(decode({ ...w.grant(), extra: 1 }))).toBe(false);
    const g = w.grant();
    expect(Exit.isSuccess(decode({ ...g, body: { ...g.body, categories: [] } }))).toBe(false);
    expect(Exit.isSuccess(decode({ ...g, signatures: [{ ...g.signatures[0], alg: "Ed25519" }] }))).toBe(false);
    expect(OrganizationId.make("org-a")).toBe("org-a");
    expect(() => RecordId.make("")).toThrow();
  });
});

describe("signatures (ML-DSA-87, glanis/v2)", () => {
  it("verifies, and fails on tampering or the wrong key", () => {
    const k = crypto.generateSigningKeyPair();
    const other = crypto.generateSigningKeyPair();
    const signed = sign(crypto, { type: "t", v: 1 }, k.seed);
    expect(signed.signatures[0]?.alg).toBe("ML-DSA-87");
    expect(signed.signatures[0]?.keyId).toBe(crypto.keyIdOf(k.publicKey));
    expect(isSignedBy(crypto, signed, k.publicKey)).toBe(true);
    expect(isSignedBy(crypto, signed, other.publicKey)).toBe(false);
    expect(isSignedBy(crypto, { ...signed, body: { type: "t", v: 2 } }, k.publicKey)).toBe(false);
  });
  it("finds a valid signature behind a decoy with the same key ID", () => {
    const k = crypto.generateSigningKeyPair();
    const real = sign(crypto, { type: "t", v: 1 }, k.seed);
    const decoy = sign(crypto, { type: "t", v: 2 }, k.seed).signatures[0];
    expect(isSignedBy(crypto, { ...real, signatures: [decoy, ...real.signatures] } as typeof real, k.publicKey)).toBe(
      true,
    );
  });
  it("refuses malformed public keys and unknown algorithms", () => {
    const k = crypto.generateSigningKeyPair();
    expect(isValidPublicKey(k.publicKey)).toBe(true);
    expect(isValidPublicKey(k.publicKey.slice(0, -4))).toBe(false);
    expect(isValidPublicKey("00".repeat(32))).toBe(false);
    const signed = sign(crypto, { type: "t" }, k.seed);
    const downgraded = {
      ...signed,
      signatures: [{ ...(signed.signatures[0] as SignatureValue), alg: "Ed25519" as "ML-DSA-87" }],
    };
    expect(isSignedBy(crypto, downgraded, k.publicKey)).toBe(false);
  });
  it("binds the object type, so a signature cannot be replayed as another type", () => {
    const k = crypto.generateSigningKeyPair();
    const signed = sign(crypto, { type: "grant", v: 1 }, k.seed);
    expect(isSignedBy(crypto, { ...signed, body: { type: "revocation", v: 1 } }, k.publicKey)).toBe(false);
  });
});

describe("grantCovers", () => {
  it("covers a matching, authentic record", () => {
    const w = world(crypto);
    expect(evaluateGrant(w.grant(), w.bundle(), w.ctx(), "delivery")).toEqual({ covered: true, reasons: [] });
  });

  describe("rule 1: signatures and patient match", () => {
    it("rejects tampered content", () => {
      const w = world(crypto);
      const v = w.version();
      const tampered = { ...v, content: { title: "No known allergies" } };
      expect(evaluateGrant(w.grant(), w.bundle(tampered), w.ctx(), "delivery").reasons).toContain(
        "record-signature-invalid",
      );
    });
    it("rejects a record signed by another organization's key", () => {
      const w = world(crypto);
      const forged = w.version({}, undefined, w.orgB);
      expect(evaluateGrant(w.grant(), w.bundle(forged), w.ctx(), "delivery").reasons).toContain(
        "record-signature-invalid",
      );
    });
    it("rejects a grant not signed with K_B", () => {
      const w = world(crypto);
      expect(evaluateGrant(w.grant({}, w.kA), w.bundle(), w.ctx(), "delivery").reasons).toContain(
        "grant-signature-invalid",
      );
    });
    it("rejects a record about another patient (subject chain broken)", () => {
      const w = world(crypto);
      const otherPatient = w.version({ subject: Subject.make("someone-else") });
      expect(evaluateGrant(w.grant(), w.bundle(otherPatient), w.ctx(), "delivery").reasons).toContain(
        "subject-chain-invalid",
      );
    });
    it("rejects a binding signed by only one of the two keys", () => {
      const w = world(crypto);
      const half = { ...w.binding, signatures: w.binding.signatures.slice(0, 1) };
      expect(evaluateGrant(w.grant(), w.bundle(undefined, { binding: half }), w.ctx(), "delivery").reasons).toContain(
        "subject-chain-invalid",
      );
    });
    it("rejects the grantee's own records", () => {
      const w = world(crypto);
      const own = w.version({ organizationId: ORG_B }, undefined, w.orgB);
      expect(evaluateGrant(w.grant(), w.bundle(own), w.ctx(), "delivery").reasons).toContain("own-record");
    });
  });

  describe("rule 2: still active", () => {
    it("stops at expiry", () => {
      const w = world(crypto);
      expect(evaluateGrant(w.grant(), w.bundle(), w.ctx({ now: "2026-07-01T00:00:00.000Z" }), "held").reasons).toEqual([
        "grant-expired",
      ]);
    });
    it("stops on a revocation signed with K_B, and ignores one signed with another key", () => {
      const w = world(crypto);
      const body = {
        type: "revocation" as const,
        grantId: w.grant().body.id,
        patientRef: w.granteeLink.body.subject,
        issuedAt: NOW,
      };
      expect(
        evaluateGrant(w.grant(), w.bundle(), w.ctx({ revocations: [sign(crypto, body, w.kB.seed)] }), "held").reasons,
      ).toEqual(["grant-revoked"]);
      expect(
        evaluateGrant(w.grant(), w.bundle(), w.ctx({ revocations: [sign(crypto, body, w.kA.seed)] }), "held").covered,
      ).toBe(true);
    });
    it("stops when replaced", () => {
      const w = world(crypto);
      const replacement = w.grant({ id: "grant-2" as Grant["id"], replaces: w.grant().body.id });
      expect(evaluateGrant(w.grant(), w.bundle(), w.ctx({ replacements: [replacement] }), "held").reasons).toEqual([
        "grant-replaced",
      ]);
    });
  });

  it("rule 3: requires the category", () => {
    const w = world(crypto);
    expect(evaluateGrant(w.grant({ categories: ["medications"] }), w.bundle(), w.ctx(), "delivery").reasons).toEqual([
      "category-not-granted",
    ]);
  });

  describe("rule 4: sensitivity", () => {
    it("requires an explicit opt-in for every clinician label", () => {
      const w = world(crypto);
      const labeled = w.version({ labels: ["mental-health"] });
      expect(evaluateGrant(w.grant(), w.bundle(labeled), w.ctx(), "delivery").reasons).toEqual([
        "sensitivity-not-granted",
      ]);
      expect(
        evaluateGrant(w.grant({ includeSensitive: ["mental-health"] }), w.bundle(labeled), w.ctx(), "delivery").covered,
      ).toBe(true);
    });
    it("applies late label assertions signed by the authoring organization", () => {
      const w = world(crypto);
      const assertion = sign(
        crypto,
        {
          type: "label-assertion" as const,
          organizationId: ORG_A,
          recordId: RECORD_1,
          versionId: VERSION_1,
          labels: ["hiv-sti" as const],
          issuedAt: NOW,
        },
        w.orgA.seed,
      );
      expect(evaluateGrant(w.grant(), w.bundle(), w.ctx({ labelAssertions: [assertion] }), "held").reasons).toEqual([
        "sensitivity-not-granted",
      ]);
    });
    it("never covers patient-restricted, and counts only restrictions signed with K_B", () => {
      const w = world(crypto);
      const body = {
        type: "patient-restriction" as const,
        id: w.restrictionId,
        organizationId: ORG_B,
        patientRef: w.granteeLink.body.subject,
        recordId: RECORD_1,
        labels: ["patient-restricted" as const],
        issuedAt: NOW,
      };
      const signedB = sign(crypto, body, w.kB.seed);
      expect(evaluateGrant(w.grant(), w.bundle(), w.ctx({ restrictions: [signedB] }), "held").reasons).toEqual([
        "patient-restricted",
      ]);
      const signedA = sign(crypto, body, w.kA.seed);
      expect(evaluateGrant(w.grant(), w.bundle(), w.ctx({ restrictions: [signedA] }), "held").covered).toBe(true);
      const lift = sign(
        crypto,
        {
          type: "restriction-lift" as const,
          restrictionId: w.restrictionId,
          organizationId: ORG_B,
          patientRef: w.granteeLink.body.subject,
          issuedAt: NOW,
        },
        w.kB.seed,
      );
      expect(
        evaluateGrant(w.grant(), w.bundle(), w.ctx({ restrictions: [signedB], restrictionLifts: [lift] }), "held")
          .covered,
      ).toBe(true);
    });
  });

  describe("rule 5: valid version (delivery only)", () => {
    it("does not deliver a superseded version, but keeps it covered when held", () => {
      const w = world(crypto);
      const supersession = sign(
        crypto,
        {
          type: "supersession" as const,
          organizationId: ORG_A,
          recordId: RECORD_1,
          versionId: VERSION_1,
          issuedAt: NOW,
        },
        w.orgA.seed,
      );
      const c = w.ctx({ supersessions: [supersession] });
      expect(evaluateGrant(w.grant(), w.bundle(), c, "delivery").reasons).toEqual(["version-superseded"]);
      expect(evaluateGrant(w.grant(), w.bundle(), c, "held").covered).toBe(true);
    });
    it("treats a newer signed version pointing back as a supersession", () => {
      const w = world(crypto);
      const v2 = w.version({ versionId: VersionId.make("ver-2"), previousVersionId: VERSION_1 });
      expect(evaluateGrant(w.grant(), w.bundle(), w.ctx({ knownVersions: [v2] }), "delivery").reasons).toEqual([
        "version-superseded",
      ]);
    });
    it("does not deliver entered-in-error or retracted records", () => {
      const w = world(crypto);
      const eie = sign(
        crypto,
        {
          type: "status" as const,
          status: "entered-in-error" as const,
          organizationId: ORG_A,
          recordId: RECORD_1,
          versionId: VERSION_1,
          issuedAt: NOW,
        },
        w.orgA.seed,
      );
      expect(evaluateGrant(w.grant(), w.bundle(), w.ctx({ statusAssertions: [eie] }), "delivery").reasons).toEqual([
        "version-entered-in-error",
      ]);
      expect(
        evaluateGrant(w.grant(), w.bundle(), w.ctx({ retractedRecordIds: new Set([RECORD_1]) }), "delivery").reasons,
      ).toEqual(["record-retracted"]);
    });
  });
});

describe("canRead", () => {
  it("requires care-team membership and honors a named clinician", () => {
    const w = world(crypto);
    const [drB, drC, drOther] = ["dr-b", "dr-c", "dr-other"].map((id) => ClinicianId.make(id)) as [
      ClinicianId,
      ClinicianId,
      ClinicianId,
    ];
    const reader = { organizationId: ORG_B, clinicianId: drB };
    expect(canRead(reader, [drB], w.grant(), w.bundle(), w.ctx())).toBe(true);
    expect(canRead(reader, [drOther], w.grant(), w.bundle(), w.ctx())).toBe(false);
    expect(canRead({ ...reader, organizationId: ORG_A }, [drB], w.grant(), w.bundle(), w.ctx())).toBe(false);
    const narrowed = w.grant({ grantee: { organizationId: ORG_B, clinicianId: drC } });
    expect(canRead(reader, [drB, drC], narrowed, w.bundle(), w.ctx())).toBe(false);
  });
});

describe("discovery", () => {
  const held = (organizationId: string, category: CategoryId, labels: SensitivityLabel[] = []) => ({
    organizationId: OrganizationId.make(organizationId),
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
    expect(manifestCategories(records, ORG_B)).toEqual(["allergies"]);
    expect(discoverableCategories(records, ORG_B).map((c) => c.category)).toEqual([
      "allergies",
      "conditions",
      "pregnancy",
      "encounters",
    ]);
  });

  it("lists only records authored elsewhere, and honors patient preferences", () => {
    const records = [held("org-a", "allergies"), held("org-b", "medications"), held("org-a", "encounters")];
    expect(manifestCategories(records, ORG_B)).toEqual(["allergies"]);
    expect(manifestCategories(records, ORG_B, { include: ["encounters"], exclude: ["allergies"] })).toEqual([
      "encounters",
    ]);
  });

  it("warns about withheld records and hidden pregnancy when medications are shared", () => {
    const records = [
      held("org-a", "medications", ["mental-health"]),
      held("org-a", "pregnancy", ["sexual-reproductive-health"]),
    ];
    const draft = { categories: ["medications" as const], includeSensitive: [], grantee: { organizationId: ORG_B } };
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
        appendAuditEvent(crypto, ORG_A, events.at(-1) ?? null, {
          type: "record-accessed",
          at: NOW,
          actor: { kind: "clinician", id: "dr-a" },
          subject: Subject.make("s"),
          details: { i },
        }),
      );
    }
    return events;
  }

  it("verifies and detects rewriting", () => {
    const events = chain(3);
    expect(events[0]?.prevHash).toBe(GENESIS_HASH);
    expect(findChainBreak(crypto, events)).toBe(-1);
    const rewritten = events.map((e, i) => (i === 1 ? { ...e, details: { i: 99 } } : e));
    expect(findChainBreak(crypto, rewritten)).toBe(1);
  });

  it("checks a log against a signed checkpoint the patient kept", () => {
    const org = crypto.generateSigningKeyPair();
    const events = chain(3);
    const last = events[2] as AuditEvent;
    const cp = sign(
      crypto,
      { type: "audit-checkpoint" as const, organizationId: ORG_A, seq: last.seq, head: last.hash, at: NOW },
      org.seed,
    );
    expect(matchesCheckpoint(crypto, events, cp, org.publicKey)).toBe(true);
    // An operator rebuilds the log with event 2 removed: the chain re-verifies but the checkpoint does not match.
    const rebuilt: AuditEvent[] = [];
    for (const e of [events[0], events[2]] as AuditEvent[]) {
      rebuilt.push(appendAuditEvent(crypto, ORG_A, rebuilt.at(-1) ?? null, e));
    }
    rebuilt.push(appendAuditEvent(crypto, ORG_A, rebuilt.at(-1) ?? null, events[1] as AuditEvent));
    expect(findChainBreak(crypto, rebuilt)).toBe(-1);
    expect(matchesCheckpoint(crypto, rebuilt, cp, org.publicKey)).toBe(false);
  });
});

describe("shared schemas", () => {
  it("accept only real instants as date-times", () => {
    const ok = (t: string) => Exit.isSuccess(Schema.decodeUnknownExit(IsoDateTime)(t));
    expect(ok("2028-02-29T23:59:59.999Z")).toBe(true);
    expect(ok("2026-06-01T09:00:00+02:00")).toBe(true);
    for (const bad of [
      "2026-02-29T00:00:00Z",
      "2026-02-30T00:00:00Z",
      "2026-01-01T24:00:00Z",
      "2026-13-01T00:00:00Z",
      "0000-01-01T00:00:00Z",
      // RFC 3339's grammar allows these offsets, but no zone uses them and PostgreSQL refuses +16:00.
      "2026-06-01T09:00:00+16:00",
      "2026-06-01T09:00:00-14:01",
      "2026-06-01T09:00:00+23:59",
    ]) {
      expect(ok(bad)).toBe(false);
    }
    expect(ok("2026-06-01T09:00:00+14:00")).toBe(true);
    expect(ok("2026-06-01T09:00:00-12:00")).toBe(true);
    // The JSON Schema / OpenAPI pattern enforces the same ±14:00 offset bound as runtime validation.
    const pattern = new RegExp(ISO_DATE_TIME_PATTERN);
    expect(pattern.test("2026-06-01T09:00:00+14:00")).toBe(true);
    expect(pattern.test("2026-06-01T09:00:00-14:00")).toBe(true);
    expect(pattern.test("2026-06-01T09:00:00+16:00")).toBe(false);
    expect(pattern.test("2026-06-01T09:00:00-14:01")).toBe(false);
  });

  it("accept only calendar dates that exist", () => {
    const ok = (t: string) => Exit.isSuccess(Schema.decodeUnknownExit(IsoDate)(t));
    expect(ok("2028-02-29")).toBe(true);
    for (const bad of ["2026-02-29", "2026-04-31", "0000-01-01", "2026-1-01", "2026-01-01T00:00:00Z", ""]) {
      expect(ok(bad)).toBe(false);
    }
  });

  it("accept only canonical base64url signatures", () => {
    const { crypto, kA } = world(makeCryptoNoble());
    const signature = crypto.sign({ type: "t" }, kA.seed);
    const ok = (s: unknown) => Exit.isSuccess(Schema.decodeUnknownExit(Signature)(s));
    expect(ok(signature)).toBe(true);
    // 4627 bytes leave 4 unused bits in the last character: setting one decodes to the same bytes.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = alphabet[alphabet.indexOf(signature.sig.at(-1) as string) ^ 1];
    expect(ok({ ...signature, sig: `${signature.sig.slice(0, -1)}${last}` })).toBe(false);
  });

  it("parse a long-spelled number by its value, and allow any fractional-second precision", () => {
    expect(parseJson(`{"days":1.${"0".repeat(399)}}`)).toEqual({ days: 1 });
    expect(Exit.isSuccess(Schema.decodeUnknownExit(IsoDateTime)("2027-01-01T00:00:00.1230000000Z"))).toBe(true);
  });

  it("refuse to sign with more keys than the wire allows", () => {
    const { crypto, kA } = world(makeCryptoNoble());
    expect(() => sign(crypto, { type: "t" }, kA.seed, kA.seed, kA.seed, kA.seed, kA.seed)).toThrow(CryptoError);
  });
});
