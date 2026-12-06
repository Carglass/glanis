---
id: ADR-0009
title: Post-Quantum Cryptography (CNSA 2.0) and Canonicalization
status: current
date: 2026-12-06
deciders: []
supersedes: null
superseded_by: null
tags: [cryptography, pqc, signatures, canonicalization, persistence, interop]
---

# ADR-0009: Post-Quantum Cryptography (CNSA 2.0) and Canonicalization

## Context

Records, grants, link statements and audit checkpoints are signed objects that patients carry between organizations and keep for decades ([ADR-0002](./0002-patient-custody-and-sync.md) §2, §5, §6; [ADR-0003](./0003-consent-discovery-and-grants.md) §5). Signatures made today must still be trustworthy after large quantum computers exist, and anything encrypted today can be harvested and decrypted later. Foundation uses Ed25519, SHA-256 and XChaCha20-Poly1305 ([ADR-0005](./0005-language-runtime-and-tooling.md) §1, §3), none of which meets that bar.

The architecture council chose a **pure CNSA 2.0 suite**. This ADR fixes that suite, the wire format of signatures, the canonical form that is signed, how signed bytes are stored, and how every runtime proves it implements the protocol identically. [ADR-0008](./0008-effect-architecture-and-polyglot-boundary.md) §1 makes this protocol, its OpenAPI contract and its conformance vectors the hard contract, so they have to be exact.

Facts marked as verified come from the compatibility spike of 2026-12-06:

- Node.js 26.14.0 with OpenSSL 3.5.9;
- `@noble/post-quantum` 0.7.1, `@noble/hashes` 2.4.0 and `@noble/ciphers` 2.4.0;
- headless Chromium 143;
- the Hermes VM built from `hermes-v260318099.0.5`.

## Decision

### 1. Algorithm suite

| Purpose | Algorithm | Standard |
| ------- | --------- | -------- |
| Signatures | **ML-DSA-87**, pure mode (not HashML-DSA) | FIPS 204 |
| Key encapsulation | **ML-KEM-1024** | FIPS 203 |
| Hash | **SHA-384** | FIPS 180-4 |
| Authenticated encryption | **AES-256-GCM**, 96-bit random nonce, 128-bit tag | SP 800-38D |
| Key derivation | **HKDF-SHA-384** | RFC 5869 / SP 800-56C |
| Password hardening (patient backups only) | Argon2id, ahead of the CNSA primitives ([ADR-0010](./0010-key-custody-and-patient-recovery.md) §3) | RFC 9106 |

- **No classical primitives in the application layer.** Ed25519, SHA-256 and XChaCha20-Poly1305 are retired from the application layer. No classical or composite signature runs alongside ML-DSA: Glanis is pre-production, so there are no legacy verifiers to keep working.
- **Argon2id is not a CNSA algorithm.** It only slows down guessing of a human-held secret. Confidentiality and integrity always come from ML-KEM-1024 and AES-256-GCM.

**Why SHA-384 rather than SHA-512.** CNSA 2.0 allows either. SHA-384 is chosen because:

- **No length extension.** It is truncated SHA-512, so it is not open to length-extension attacks. That makes `H(prefix || message)` constructions safe by default.
- **Matches the TLS profile (§5).** It is the hash of `TLS_AES_256_GCM_SHA384` and the hash paired with the P-384 half of the hybrid group.
- **Smaller.** Its 48-byte digests make every key ID and audit-chain hash 16 bytes smaller than SHA-512 would.
- **Same speed and availability.** It runs at the same speed as SHA-512 on 64-bit CPUs. `node:crypto` (`createHash('sha384')`), WebCrypto (`SHA-384`) and `@noble/hashes` (`sha384`) all provide it, and the spike verified that they produce byte-identical output.
- **No effect on ML-DSA.** ML-DSA-87 uses SHAKE256 internally whatever we choose, so this choice affects only Glanis's own hashes.

### 2. Keys and encodings

- **Encoding.**
  - On the wire and in JSON, all binary values are **base64url without padding** (RFC 4648 §5).
  - Decoders are strict. They reject padding, characters outside the alphabet, and non-zero trailing bits.
  - Databases store raw bytes: `BYTEA` in PostgreSQL, `BLOB` in SQLite.
- **Public keys** are the raw FIPS encodings: ML-DSA-87 2592 bytes, ML-KEM-1024 1568 bytes.
  - SPKI DER appears only at PKI, KMS and HSM boundaries. It is a fixed 22-byte prefix followed by the raw key (verified):
    - ML-DSA-87: `30820a32300b060960864801650304031303820a2100`
    - ML-KEM-1024: `30820632300b06096086480165030404030382062100`
- **Private keys are seeds only.**
  - ML-DSA-87: the 32-byte FIPS 204 seed ξ.
  - ML-KEM-1024: the 64-byte `d || z`.
  - Expanded secret keys (4896 and 3168 bytes) are derived when needed and never stored or exchanged. Node cannot import them anyway: the `raw-private` import is refused (verified).
  - Node's seed-only PKCS#8 form for ML-DSA-87 is 54 bytes, and its JWK form is `kty: "AKP"` with `priv` = seed.

### 3. Signatures, key IDs and the signing input

```ts
interface Signature {
  alg: "ML-DSA-87"; // allow-list; anything else is rejected, never downgraded
  keyId: string;    // base64url(SHA-384(...)), 64 characters, see below
  sig: string;      // base64url of the 4627-byte ML-DSA-87 signature
}
interface Signed<T extends { type: string }> { body: T; signatures: Signature[] }
```

**Key ID.** The key ID is a fingerprint of the algorithm and the public key, in a domain-separated, length-unambiguous form:

```
keyId = base64url( SHA-384( "glanis/keyid/v1" || 0x00 || UTF8(alg) || 0x00 || publicKeyBytes ) )
```

- **Not truncated.** The full 48-byte digest is used. Key IDs index directories that third parties populate. Truncating to 128 bits would leave only 64-bit collision resistance, well below the suite's level, and the full ID is still about 40 times smaller than the key.
- **Change from Foundation.** In Foundation the key ID was the hex public key itself. Now the verifier resolves the key ID through the organization key directory, or through the key pinned at link time.
- **Verifiers recompute it.** A verifier recomputes the key ID from the resolved key and refuses a mismatch.

**Signing input.** For an object of type `t`:

```
M = UTF8("glanis/v2/" + t + "\n") || JCS(body)
sig = ML-DSA-87.Sign(sk, M, ctx = empty)
```

- **Domain separation in the message.** The prefix stays in the message, as in Foundation, so a signature over one object type can never be replayed as another. The version moves from `v1` to `v2` because the algorithm and the canonical form change.
- **Empty FIPS 204 context string, on purpose.**
  - It is the one mode every signer backend can do. `effect/crypto`'s ML-DSA only supports the empty context, and non-empty-context support in KMS and PKCS#11 HSMs is not verified ([ADR-0010](./0010-key-custody-and-patient-recovery.md) §1).
  - Node and noble interoperate with and without a context (verified), so a later move to context-based separation only needs a new prefix version.
- **Signing is hedged (randomized).**
  - Node's `crypto.sign` is always hedged: `{ deterministic: true }` is silently ignored (verified).
  - Verifiers must accept any valid signature. Nothing may compare or deduplicate signature bytes; deduplication uses the signed body.
- **Verification rules.** Verification succeeds only if all of these hold:
  - `alg` is on the allow-list;
  - the key ID resolves to a key, and recomputing the key ID from that key matches;
  - the key and signature have exactly the expected lengths;
  - ML-DSA-87 verification of `M` succeeds.

  Any signature by the expected key may be the valid one. The existing rule stays: the verifier never stops at the first signature with a matching key ID.

### 4. Canonicalization: strict RFC 8785 (JCS) over I-JSON

Signed bodies are **I-JSON** (RFC 7493), serialized with the **JSON Canonicalization Scheme** (RFC 8785) and encoded as UTF-8. The current `canonicalize` already follows JCS: keys sorted by UTF-16 code units, ECMAScript number and string serialization. It is tightened as follows:

- **Lone surrogates are rejected.** A string value or member name that is not well-formed UTF-16 is rejected with an error, never repaired.
  - A UTF-8 encoder silently replaces a lone surrogate with U+FFFD. The spike's `TextEncoder` turned `"\uD800"` into `EF BF BD`. Two different strings could then sign the same bytes, or two runtimes could sign different ones.
  - The check uses `String.prototype.isWellFormed`, which is available on Node 26, Chromium 143 and Hermes (verified).
- **Noncharacters, U+0000 and invalid UTF-8 are rejected.**
  - Unicode noncharacters are rejected, as I-JSON requires. `isWellFormed` does not catch them, so they need their own check.
  - U+0000 is rejected as a Glanis rule, because PostgreSQL `jsonb` cannot store it in the projection (§8).
  - Inbound bytes that are not valid UTF-8 are rejected before parsing.
- **Numbers follow I-JSON.** They must be finite IEEE-754 doubles, which JCS serializes byte-exactly, including decimals. Non-finite numbers are rejected, as today.
  - **Glanis rule:** integers outside ±(2⁵³−1) are also rejected. I-JSON only advises against them, because other languages cannot read them back exactly.
  - This is a canonicalization rule only. Modeling is separate: a clinical decimal whose written precision matters, such as FHIR `decimal` `1.10`, should be carried as a string, because a double cannot keep its trailing zero.
- **Duplicate member names are rejected** when an inbound signed object is parsed, as I-JSON requires. `JSON.parse` keeps the last duplicate silently, so the inbound parser must detect them.
- Properties whose value is `undefined` are omitted, which is the same as being absent. `undefined` inside an array, and every other non-JSON value, is rejected.

### 5. Transport: TLS 1.3 with hybrid post-quantum key exchange

Application-layer signatures and encryption are where the pure CNSA 2.0 guarantee holds end to end: every record, grant, assertion, checkpoint, audit hash and patient backup, whatever the transport. TLS is defense in depth, and its profile depends on what each peer can do:

| Leg | Key exchange groups (exactly) | Certificates | Post-quantum strength |
| --- | ----------------------------- | ------------ | --------------------- |
| Node ↔ node, node ↔ adapter | `SecP384r1MLKEM1024`, configured on **both** ends | Private PKI: ML-DSA-87 is the target. P-384 ECDSA is allowed until every adapter's TLS stack accepts ML-DSA certificates | ML-KEM-1024 in a hybrid with P-384. This is a Glanis profile: the CNSA 2.0 TLS profile draft specifies standalone `MLKEM1024`, and the locked decision is hybrid key exchange |
| Browser and mobile app ↔ node | `SecP384r1MLKEM1024:X25519MLKEM768`, with **no classical-only group** | WebPKI ECDSA P-384, because browsers don't accept ML-DSA certificates | ML-KEM-768 in practice. Not CNSA 2.0: a documented deviation (below) |

- **Common settings.** All legs require TLS 1.3 only, with `TLS_AES_256_GCM_SHA384`.
- **What the spike verified:**
  - Node 26's default TLS client negotiates `X25519MLKEM768`, so the node-to-node profile must set `SecP384r1MLKEM1024` explicitly on the client too.
  - Node ↔ Node negotiates `SecP384r1MLKEM1024` and `MLKEM1024`, including with an ML-DSA-87 server certificate.
  - Chromium 143 cannot connect to a `SecP384r1MLKEM1024`-only server (`ERR_SSL_NO_SUITABLE_KEY_SHARE`). It connects with `X25519MLKEM768`.
  - Chromium 143 also connects over classical P-384 if the server allows it. That is why the browser profile lists hybrid groups only.
- **Browser and mobile deviation.** `X25519MLKEM768` is the strongest key exchange current browsers offer. It is not CNSA 2.0, because it combines ML-KEM-768 with X25519. We accept it on these legs and nowhere else. The application layer above stays pure CNSA 2.0.
- **Mobile is unverified.** Hybrid support in the iOS and Android platform TLS stacks has not been verified. It is a Phase 4 gate, and the profile fails closed: it never falls back to classical key exchange.

### 6. The `Crypto` service

[ADR-0008](./0008-effect-architecture-and-polyglot-boundary.md) §3 defines `Crypto` as an Effect service. It provides:

- SHA-384 and HKDF-SHA-384;
- ML-DSA-87: public key from seed, sign from seed (patient keys only, since organization keys sign through `OrgSigner`), and verify;
- ML-KEM-1024: key generation from a seed, encapsulate and decapsulate;
- AES-256-GCM seal and open;
- a CSPRNG.

| Layer | Backend | Runtimes | ML-DSA-87 sign / verify (verified) |
| ----- | ------- | -------- | ---------------------------------- |
| `CryptoNodeLive` (in `services/core`) | `node:crypto` / OpenSSL 3.5 | Node 26 | 0.72 ms / 0.18 ms |
| `CryptoNobleLive` (in `packages/domain`) | `@noble/post-quantum` 0.7.1, `@noble/hashes` 2.4.0, `@noble/ciphers` 2.4.0 | Node, browsers, Hermes | Node 7.4 ms / 2.0 ms; Chromium 143 13 ms / 2.4 ms; Hermes CLI ≈107 ms / ≈44 ms |

**Node 26 API (verified):**

- **ML-DSA-87:**
  - Keys: `crypto.createPrivateKey({ key: seed, format: 'raw-seed', asymmetricKeyType: 'ml-dsa-87' })`, and `createPublicKey(...)` for the public key.
  - Export: `export({ format: 'raw-seed' | 'raw-public' })`.
  - Sign and verify: `crypto.sign(null, M, key)` and `crypto.verify(null, M, publicKey, sig)`.
  - A context string is passed as `{ key, context }`.
- **ML-KEM-1024:** `crypto.encapsulate(publicKey)` returns `{ sharedKey, ciphertext }`, and `crypto.decapsulate(privateKey, ciphertext)` returns the shared key.
- **WebCrypto** also supports `ML-DSA-87` and `ML-KEM-1024` (`raw-seed`, `raw-public`, `spki`, `pkcs8`, `jwk`, `encapsulateBits`). The layer uses the `node:crypto` API.

**noble API (verified):**

- `ml_dsa87.keygen(seed32)`, `sign(M, secretKey, { context?, extraEntropy? })` and `verify(sig, M, publicKey, { context? })`.
- `ml_kem1024.keygen(seed64)`, `encapsulate(publicKey, msg?)` and `decapsulate(cipherText, secretKey)`.
- `extraEntropy: false` makes signing deterministic. It is used only to generate test vectors.

**Interoperability (verified, 25 random seeds each):**

- the same seed gives byte-identical public keys for both algorithms;
- ML-DSA-87 signatures verify across the libraries in both directions, with and without a context;
- a signature made with a context is rejected without it, by both libraries;
- ML-KEM-1024 encapsulation and decapsulation work across the libraries in both directions;
- SHA-384, SHA-512, AES-256-GCM (`ciphertext || tag`) and Argon2id give byte-identical output.

**Why not `effect/crypto`.** Its `Signature` module (4.2.0) offers ML-DSA, but it is `@stability unstable`, has no ML-KEM, and needs WebCrypto ML-DSA. That exists only in Node ≥ 24.7 and Chrome 155, not in Hermes, Firefox or Safari.

### 7. Golden conformance vectors

Committed JSON vector files are the executable form of this ADR. Each runtime runs them on every pull request: Node (Vitest, both layers), a browser (Vitest browser mode, Chromium) and Hermes ([ADR-0008](./0008-effect-architecture-and-polyglot-boundary.md) §7). The spike ran Node-generated vectors on Chromium 143 and on Hermes, from source and from `-O` bytecode, and all of them passed.

| Set | Positive cases | Negative cases |
| --- | -------------- | -------------- |
| JCS | input → canonical bytes (hex) | lone surrogate in a value and in a key, non-finite number, unsafe integer, duplicate member name |
| Base64url | — | padding, invalid character, non-zero trailing bits |
| SHA-384 / HKDF-SHA-384 | standard and Glanis-specific inputs | — |
| Key ID | `alg` + public key → key ID | — |
| ML-DSA-87 | seed → public key; `(publicKey, M, sig)` verifies | flipped bit, wrong length, unknown `alg`, signature made with a non-empty context |
| ML-KEM-1024 | 64-byte seed → public key; `(seed, ciphertext)` → shared secret | — |
| AES-256-GCM | key, nonce, AAD, plaintext → `ciphertext || tag` | tampered tag or AAD |
| Audit chain | event sequence → hashes, from `GENESIS_HASH` | — |

**Signature vectors are verify-only.** Signing is hedged, so no runtime can be expected to reproduce signature bytes. Each runtime also runs its own sign-then-verify round trip. Vectors are generated by a reviewed script on Node and cross-checked with noble before they are committed.

### 8. Storing the exact signed bytes (amends ADR-0006)

- **Signed bytes are the record, stored per signed object.** Each signed object is stored with its exact `M` (§3) as `BYTEA` and its own signatures. That is one entry per object, not one per row.
  - Rows that hold several independently signed objects reference or contain one entry per object. A delivery bundle, for example, holds a record, a link statement, a binding, assertions and restrictions, and some feed payloads also hold several.
  - Audit events are hashed, not signed. Each event row keeps its canonical preimage, `JCS(event without hash)`, as `BYTEA`, next to the 48-byte hash. Both are separate from the signed checkpoints that cover them.
  - The existing `jsonb` column stays as a **query projection** only.
  - Verification, export and re-delivery always use the stored bytes, never a re-serialization of `jsonb`, which normalizes key order and numbers.
  - Both are written from the same value in the same `INSERT`. A repository test checks, for every row type, that the `jsonb` canonicalizes back to the stored bytes.
- **Append-only invariants are unchanged.** [ADR-0006](./0006-node-persistence.md) §3 triggers already reject `UPDATE` and `DELETE` on whole rows of `record_versions`, `audit_events` and `feed_entries`, so they cover the new columns.
- **Mutable tables get column-level immutability.** Some tables hold signed objects next to mutable state: `grants`, `patient_links` and the `received_*` tables. They get a trigger that rejects any change to their signed-bytes and signature columns once set.
- **Audit chain hash.** Each hash is `SHA-384(JCS(event without hash))`, stored as 48-byte `BYTEA`.
  - **`GENESIS_HASH` becomes 48 zero bytes.** Its base64url form is 64 `A` characters. It replaces the 64 hex zeros used with SHA-256.
- **No data migration.** Foundation databases are development-only, so existing Ed25519 and SHA-256 data and chains are not migrated. The new schema arrives as numbered migrations, and development nodes are reset.

### 9. Delivery verification outside the organization lock (amends ADR-0006 §5)

Today `ingestDelivery` verifies every signature chain while holding the organization's `audit_heads` lock. With ML-DSA-87, verification takes 0.18 ms natively and about 2 ms in noble per signature, and a delivery bundle carries several signatures per record. Holding the lock for that work would serialize all of an organization's writes behind cryptography. Ingest is split in two:

1. **Verify, with no transaction and no lock.** The node:
   - parses the bundle and enforces size limits;
   - builds the canonical bytes;
   - resolves keys from a read-only snapshot of the directory and the links;
   - verifies every signature: the record, link statement, delivery binding, label assertions, restrictions and the grant.

   The result is the verified objects plus the set of key IDs they rely on. Verified results may be cached, keyed by SHA-384 of `keyId || sig || M`.
2. **Commit, inside `orgTransaction`, with the audit head locked first.** The node takes row locks in a fixed order: the audit head, then authorization rows, then key-directory rows. The authorization rows are the device credential, and this organization's patient link with its link generation.
   - **A source organization's link is evidence, not a row.** Its link statement is verified cryptographically in phase 1. It is never locked, and it is never read through this organization's RLS scope.
   - This is the same whether the source organization is on this node or another.
   - When a source link changes, receivers see it only through a newer signed link statement, which is a matter for the trust ADR (ADR-0010 §1). Inside the transaction the node:
   - **re-checks the device credential** that authenticated the request. A credential revoked meanwhile, for example by a remote kill (ADR-0010 §4), aborts the commit;
   - **re-checks every relied-on binding with `SELECT … FOR SHARE`.** Transactions that rotate or revoke a key, or replace a link, take the same rows `FOR UPDATE` in the same order, so neither side can change underneath the other. This needs no signature re-verification. The check never trusts a timestamp written by the signer (`issuedAt` and similar), because a holder of a stolen key can backdate:
     - **Patient signatures made with this organization's key in this request** must use the subject's **current** key for the locked link generation at this node. That covers the grant if it is new, restrictions, and the recipient's signature on the delivery binding (K_B).
     - **The source signature on the delivery binding** (K_A) is checked only in phase 1, against the source organization's signed link statement. It is not part of this commit-time check.
     - **State accepted earlier** (stored grants and restrictions, held copies) keeps the signer and link generation recorded when it was accepted. It is evaluated against that, never re-verified against the current key. Rotating a patient key therefore does not invalidate existing sharing, and it does not drop a restriction (ADR-0010 §4).
     - **Organization keys** on delivered records: a **retired** key stays valid for verification, because retirement is not compromise. A **revoked** key is rejected. Whether anything signed before a compromise stays trustworthy is left to the organization key distribution and trust ADR (ADR-0010 §1);
   - re-loads the grant with a row lock;
   - **runs the consent evaluation with no cryptography.** The evaluation takes as input the objects verified in phase 1 and the facts accepted earlier. Today `grantCovers` verifies signatures and hashes content itself. It is split so that the locked part does neither, and a test asserts that no signature is verified inside the transaction;
   - writes the delivery as today.

This extends the lock order of ADR-0006 §5. The audit head still comes first.

### Relationship to earlier ADRs

- **ADR-0002 §2** asks for "a content hash over a fixed canonical serialization" and "a signature … with its key ID". This ADR makes those concrete without changing the requirement.
- **ADR-0005 §1 and §3** (Ed25519, SHA-256, XChaCha20-Poly1305) are replaced. ADR-0005 as a whole is superseded by ADR-0008.
- **ADR-0006** stays current. §3 is extended (§8 above) and §5 is amended (§9 above).
- **ADR-0007 §1** keeps its linking flow. Its per-organization patient keys and organization keys become ML-DSA-87.

## Alternatives Considered

- **Composite or hybrid signatures (Ed25519 + ML-DSA):** protect against a flaw in ML-DSA, but double the formats and verification paths. They also conflict with the locked pure-CNSA decision, and Glanis has no classical-only verifiers to support.
- **ML-DSA-65 and ML-KEM-768:** smaller and faster, but not CNSA 2.0.
- **SLH-DSA:** a conservative hash-based design, but its signatures are much larger and signing is slow. It may later suit rarely-used root keys.
- **HashML-DSA:** not needed, because signed messages are small. Pure ML-DSA is the default recommended in FIPS 204.
- **SHA-512:** equally CNSA-compliant. Rejected for length extension and size (§1).
- **FIPS 204 context strings instead of the message prefix:** interoperate in Node and noble, but backend support is uncertain (§3).
- **Re-canonicalizing from `jsonb` instead of storing bytes:** breaks as soon as any normalization differs, and gives an auditor nothing exact to check.
- **CBOR/COSE:** compact and standard. ML-DSA COSE profiles are still drafts, JSON with JCS keeps signed objects readable and reuses the existing serializer, and adapters already speak JSON through OpenAPI.

## Consequences

### Positive
- Signatures made today stay trustworthy after a cryptographically relevant quantum computer exists, and backups resist harvest-now-decrypt-later.
- The protocol is exact down to the byte, and every runtime proves it with the same vectors, which is what lets non-TypeScript adapters interoperate (ADR-0008 §1).
- Stored signed bytes make re-verification and audit independent of JSON normalization.
- Verification no longer holds the organization lock.

### Trade-offs & Risks
- **Size.** An ML-DSA-87 signature is 4627 bytes (Ed25519: 64) and a public key is 2592 bytes (Ed25519: 32). Feeds, delivery bundles and stored rows grow accordingly.
- **Mobile speed.** Pure-JS verification on Hermes took about 44 ms per signature on the desktop CLI. A large first sync must verify in the background, with the verification cache, and may later need a native `Crypto` layer on the device.
- **Browser and mobile transport.** It stays below CNSA 2.0 until browsers and platform TLS stacks offer `SecP384r1MLKEM1024` (§5).
- **No migration path.** All Foundation data and keys are discarded. That is acceptable only because nothing is in production.

## Follow-ups

- Phase 1: the `Crypto` service with both layers, strict base64url and JCS (lone-surrogate, integer and duplicate-key rules), the vector files and the Node, browser and Hermes runners.
- Phase 2: the `Signature` format, the `glanis/v2` signing input, key-ID directory lookup, the `signed_message` columns and immutability triggers, the SHA-384 audit chain, and two-phase delivery ingest.
- Phase 4: verify hybrid TLS on iOS and Android platform stacks, and measure on-device verification cost.
- Revisit composite signatures and context strings if NIST or NSA guidance, or backend support, changes.
