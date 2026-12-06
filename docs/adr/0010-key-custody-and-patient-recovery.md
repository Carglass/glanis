---
id: ADR-0010
title: Key Custody and Patient Wallet Recovery
status: current
date: 2026-12-06
deciders: []
supersedes: null
superseded_by: null
tags: [keys, custody, mobile, recovery, security, pqc]
---

# ADR-0010: Key Custody and Patient Wallet Recovery

## Context

Two kinds of keys carry all the trust in Glanis: **organization signing keys**, which sign records, assertions, link statements and checkpoints, and **per-organization patient keys**, which sign grants, revocations, restrictions and delivery bindings ([ADR-0002](./0002-patient-custody-and-sync.md) §6, [ADR-0003](./0003-consent-discovery-and-grants.md) §5). Foundation took known shortcuts with both:

- **Organization keys.** They are stored in plaintext in PostgreSQL, so every database backup is also a key backup ([ADR-0006](./0006-node-persistence.md) §8). There is one key per organization and no rotation ([ADR-0007](./0007-interim-linking-and-key-directory.md) §4).
- **Patient keys.** They live inside one encrypted wallet document whose data key is in `expo-secure-store` with no user authentication. There is no recovery: losing the device loses the wallet ([ADR-0007](./0007-interim-linking-and-key-directory.md) §6, ADR-0002 "Device loss").

[ADR-0009](./0009-post-quantum-cryptography-and-canonicalization.md) moves every key to ML-DSA-87 or ML-KEM-1024. [ADR-0008](./0008-effect-architecture-and-polyglot-boundary.md) puts keys behind the `OrgSigner` and `KeyVault` services and moves the wallet to SQLCipher. This ADR decides where the keys live, how they are protected, and how a patient recovers after losing a device.

Nodes range from a solo practice with no operations staff to a hospital with HSMs, so custody has to be tiered behind one interface. Facts marked as verified come from the 2026-12-06 spike ([ADR-0008](./0008-effect-architecture-and-polyglot-boundary.md), [ADR-0009](./0009-post-quantum-cryptography-and-canonicalization.md)).

## Decision

### 1. Organization signing keys: tiered custody behind `OrgSigner`

`OrgSigner` is the only way the core signs as an organization. It never returns key material:

- `sign(organizationId, message)` returns a `Signature` made with the active key;
- `keys(organizationId)` returns public keys with their status;
- `rotate(organizationId, expectedActiveKeyId)` creates or stages the successor key, signs the rotation statement with both keys, and returns it. In the same transaction as the statement and its audit event, the core then makes the successor the active key. That transaction runs only if the active key is still `expectedActiveKeyId`.

| Tier | Layer | Where the ML-DSA-87 seed lives | Intended for |
| ---- | ----- | ------------------------------ | ------------ |
| Development and tests | `OrgSignerMemory` | Process memory (random, or fixed test seeds) | `pnpm dev`, tests. It refuses to start outside development or test mode |
| Small clinic | `OrgSignerSealedFile` | A keyfile holding the 32-byte seed, AES-256-GCM-encrypted under a key-encryption key (KEK). The KEK is sealed to the host TPM 2.0 (for example with `systemd-creds encrypt --with-key=tpm2`), or, without a TPM, derived from an operator passphrase with Argon2id | Single-server nodes without a dedicated operations team |
| Hospital | `OrgSignerKms`, `OrgSignerPkcs11` | A non-exportable key in a cloud KMS or a PKCS#11 HSM | Larger nodes with key-management infrastructure |

Rules:

- **No private key material in PostgreSQL.**
  - The `organizations.secret_key` column is removed.
  - The database keeps only public keys and metadata: key ID, algorithm, status, `validFrom`, `retiredAt`, `revokedAt`, custody tier, and an opaque backend handle such as a KMS key ARN or a PKCS#11 URI.
  - A database backup therefore never contains a signing key.
  - The sealed keyfile is kept outside the database data directory and backed up separately.
  - **Recovering the KEK on new hardware.** A KEK sealed to a TPM cannot be unsealed on replacement hardware. The KEK is therefore also wrapped a second time, using the §3 construction under an **operator recovery secret** `R_op`.
    - `R_op` is 256 random bits, printed or split between two people, and kept offline.
    - The backup derives the operator recovery key pair and its `psk` from `R_op` exactly as §3 does for patients, with `glanis-kek-envelope/v1` as the format label.
    - The host keeps only the public key and the `psk`, sealed alongside the keyfile.
    - On a replacement host, the operator enters `R_op`. The host re-derives the private key and the `psk`, opens the envelope, and re-seals the KEK to the new TPM.
    - Both wrappings are part of the keyfile backup.
  - Losing the signing key would also break every patient's pin, because a rotation must be signed by the old key. Restoring onto a replacement host is a documented and tested procedure (Phase 3).
- **Backends must sign pure ML-DSA-87 with an empty context string** ([ADR-0009](./0009-post-quantum-cryptography-and-canonicalization.md) §3).
  - Support for this in specific KMS and HSM products is **not yet verified**.
  - An onboarding check signs a fixed message through the backend and verifies it with `CryptoNodeLive`, followed by the conformance vectors. A backend that fails is not supported.
- **Rotation.**
  - An organization has one active signing key and any number of retired keys that remain valid for verification.
  - Rotating creates a new key and publishes an **organization key-rotation statement**, a signed object: `{ type: "org-key-rotation", organizationId, newKeyId, newPublicKey, validFrom }`. It is signed by the current key and by the new key, which proves possession.
  - A patient app that pinned an organization key at link time ([ADR-0007](./0007-interim-linking-and-key-directory.md) §5) follows this chain from its pinned key. It never accepts a replacement key that is not chained to it.
- **Retirement is not revocation.**
  - A **retired** key stops signing but stays valid for verifying what it signed.
  - A **revoked** (compromised) key records `revokedAt` and is rejected from then on.
  - Signed objects carry only timestamps the signer chose, so a stolen key can backdate. "Dated before `revokedAt`" therefore proves nothing on its own.
  - Which signatures from before a compromise stay trustworthy, for example those covered by checkpoints witnessed earlier (ADR-0002 §5), belongs to the still-pending organization key distribution and trust ADR. This ADR provides the custody and rotation mechanics it will build on.
- **Signing is audited.** Each operation goes through the core's transaction, which writes the audit event (ADR-0008 §4: the core stays the only signer).

### 2. Patient keys on the device

**Device master key (DMK).** On first launch the app generates a random 256-bit DMK. It is stored with `expo-secure-store` (58.0.3) as follows:

- **Options:** `requireAuthentication: true` and `keychainAccessible: WHEN_PASSCODE_SET_THIS_DEVICE_ONLY`.
- **Hardware backing.** On Android, the stored value is encrypted by an Android Keystore AES key created with `setUserAuthenticationRequired`, which uses TEE or StrongBox hardware where available, and is unlocked through a `BiometricPrompt` `CryptoObject`. On iOS, the Keychain item carries a `.biometryCurrentSet` access control. Both were verified in the 58.0.3 sources.
- **Biometric only.**
  - In 58.0.3 the gate is **biometric only** on both platforms: there is no fallback to the device passcode.
  - A patient with no enrolled biometrics (`canUseBiometricAuthentication()` returns `false`) cannot use this option.
  - Phase 4 must therefore add passcode fallback through a thin native Expo module or an upstream option: iOS `.userPresence`, and Android `setUserAuthenticationParameters(0, AUTH_BIOMETRIC_STRONG | AUTH_DEVICE_CREDENTIAL)`.
  - Until then, a device without enrolled biometrics cannot hold a production wallet.
- **Never synced.** `THIS_DEVICE_ONLY` keeps the DMK out of iCloud Keychain sync and out of device backups.
- **Lost when biometrics or the passcode change.** The platform invalidates the value when biometric enrollment changes, and `WHEN_PASSCODE_SET_THIS_DEVICE_ONLY` deletes it if the device passcode is removed. §3's local recovery envelope covers both cases.

**Derived keys.** Working keys are derived from the DMK with HKDF-SHA-384, each under a distinct `info` label:

| `info` | Key | Use |
| ------ | --- | --- |
| `glanis/device/v1/sqlcipher` | 32 bytes | SQLCipher raw key: `PRAGMA key = "x'…'"` ([ADR-0008](./0008-effect-architecture-and-polyglot-boundary.md) §6) |
| `glanis/device/v1/keyvault` | 32 bytes | AES-256-GCM key that encrypts the `KeyVault` seeds |

**Attachments.** Each attachment file has its own random AES-256-GCM key. That key is stored in the SQLCipher database row that refers to the file.

**`KeyVault`.** It holds one **32-byte FIPS 204 ML-DSA-87 seed per linked organization**. Keys are never reused across organizations (ADR-0002 §6).

- Each seed is stored AES-256-GCM-encrypted under the key-vault key, with `organizationId || keyId` as additional authenticated data.
- To sign, the vault decrypts the seed, derives the key, signs, and drops the buffers. Zeroization in JavaScript is best effort.
- A seed leaves the vault only inside an encrypted backup (§3).

**Lock and unlock.**

- **Unlock** happens when the app opens, or returns to the foreground after a lock. A biometric prompt releases the DMK, as does a passcode prompt once Phase 4 adds the fallback. The app then opens the database.
- **Auto-lock in the background.** As soon as the app enters the background, and on explicit lock, the app:
  - closes the database connection;
  - drops the DMK and every derived key from memory.

  There is no grace timer. iOS may suspend the app before a timer fires, which would leave the keys in a suspended process.
  - **iOS:** system sheets such as the share sheet only make the app `inactive`, not backgrounded, so they don't trigger a lock.
  - **Android:** a system activity such as the document picker or the camera can move the app to `background`, which locks it. A flow that hands data to such an activity finishes all key use first. A backup export, for example, writes the complete encrypted backup file to app storage before it opens the picker, and the file needs no keys afterwards. A lock on return only means another biometric prompt.
- **Invalidation depends on the mode.** Biometric-only items (`.biometryCurrentSet`, or an Android key invalidated by biometric enrollment) are lost when enrollment changes. The planned passcode-capable mode (`.userPresence`, or `AUTH_DEVICE_CREDENTIAL`) behaves differently. Phase 4 documents and tests each mode, and in every case the recovery envelope (§3) is the way back.
- **No sync while locked.** Background sync does not run while the wallet is locked. Push notifications are opaque wake-ups (ADR-0002 §3), and the pull happens at the next unlock.

**Web target.** The development-only web build has no hardware key store. It keeps its "development build" banner and is not a supported way to hold keys.

### 3. Patient-controlled backup and recovery

**Recovery code.** When the wallet is set up, the app generates a **256-bit random recovery secret `R`** and shows it once as a grouped base32 recovery code. The patient writes it down, prints it or stores it in a password manager. The app never stores `R`.

**Recovery key pair.** It is derived from `R` once:

```
salt          = 16 random bytes
master        = Argon2id(R, salt, t = 3, m = 64 MiB, p = 4, length = 64)   // RFC 9106 second recommended setting; fixed for v1
seed64        = HKDF-SHA-384(master, info = "glanis/recovery/v1/kem", 64)
psk           = HKDF-SHA-384(master, info = "glanis/recovery/v1/psk", 32)
(rpk, rsk)    = ML-KEM-1024.KeyGen(seed64)
```

- **What the device keeps.** It stores `rpk`, `salt`, and `psk` inside the `KeyVault`, which is protected by the DMK. It never stores `R` or `rsk`. With `rpk` and `psk` it can make new backups at any time **without asking for the code**.
- **Why `psk` is needed.** `rpk` alone would let anyone who learns it forge a backup that decrypts correctly. Mixing `psk` into every key derivation, as in HPKE's PSK mode (RFC 9180), means only a holder of `R` or of the unlocked vault can produce a backup or envelope that restore accepts.
- **Argon2id runs twice in the wallet's life:** at setup and at restore.
- **Argon2id cost on the device.**
  - In the spike, at exactly these parameters (t = 3, m = 64 MiB, p = 4, 64-byte output), noble's pure-JS Argon2id took **15.5 s on the Hermes CLI** (desktop x86, bytecode), 666 ms in noble on Node, and 57 ms with `node:crypto` `argon2Sync`. All three outputs were byte-identical.
  - Phase 4 therefore adopts a native Argon2id implementation for the device, and must verify it against the vectors. Pure JS is only a fallback.
- **Why Argon2id at all.** `R` already has full entropy. Argon2id keeps the format safe if a patient-chosen passphrase is ever allowed, and since it runs only twice it costs little. Confidentiality still rests only on ML-KEM-1024 and AES-256-GCM ([ADR-0009](./0009-post-quantum-cryptography-and-canonicalization.md) §1).

**Backup file (`glanis-backup/v1`):**

```
header = { format: "glanis-backup/v1",                   // or "glanis-dmk-envelope/v1" for the local envelope
           kdf:  { alg: "argon2id", salt },               // t = 3, m = 64 MiB, p = 4 are fixed by v1, not read from the file
           kem:  { alg: "ML-KEM-1024", ciphertext },      // fresh encapsulation to rpk every time
           createdAt }
(ciphertext, ss) = ML-KEM-1024.Encapsulate(rpk)
H     = SHA-384(JCS(header))
key   = HKDF-SHA-384(ikm = ss || psk, salt = H, info = header.format, 32)
chunk i = AES-256-GCM(key, nonce = 0x00000000 || uint64be(i), aad = H || uint64be(i) || final_i, plaintext_i)

file  = "GLNSBK01" || uint32be(len(JCS(header))) || JCS(header)
        || for each chunk: uint32be(len(ciphertext_i || tag_i)) || ciphertext_i || tag_i
```

- **Framing.**
  - Plaintext chunks are exactly 1 MiB, except the last, which is 0 to 1 MiB.
  - `final_i` is the byte `0x01` on the last chunk and `0x00` on every other.
  - Exactly one final chunk is allowed, and it must be followed by end of file.
  - A reader rejects unknown `format` values and any header field outside v1.
- **Contents:** a manifest, every `KeyVault` seed with its organization, subject and link generation, a logical export of the wallet database, and the attachments. They are streamed chunk by chunk, so large wallets never sit whole in memory.
- **Deterministic nonces are safe.** Every backup has a fresh encapsulation and therefore a fresh key.
- **What the AAD detects.** The chunk AAD binds the header hash, the chunk index and the final flag, so truncation, reordering and splicing are detected.
- **Separate purposes.** `header.format` is the HKDF `info`, so a backup can never be accepted as a DMK envelope or the other way round.
- **Where backups go is the patient's choice.** They can export the file through the platform file picker or share sheet (Files, Google Drive, iCloud Drive), or store it as an opaque blob on a linked node, which cannot decrypt it.
- **No platform auto-backup.** The SQLCipher database and the key files are excluded from iCloud backup and Android Auto Backup, so backups only ever happen in this format.

**Restoring.**

1. The patient enters the recovery code.
2. The app recomputes `rsk` and `psk`, then decapsulates.
3. It decrypts and authenticates every chunk into a **staging area**: a staging database under the new device's own DMK, plus staging copies of the attachment files, re-encrypted under new per-file keys.
4. Only once the final chunk and end of file have both been validated does it promote the database and the attachments together as the wallet. A failure at any point discards the whole staging area.

Restoring data does **not** by itself restore authority at organizations (§4).

**Local recovery envelope.** The app also stores the DMK in its private files as a `glanis-dmk-envelope/v1` file: the same construction, with a one-chunk payload. If a biometric change invalidates the DMK (§2), the recovery code unlocks the wallet on the same device without a backup file.

**Changing the recovery code.** The app generates a new `R` and recovery key pair, re-creates the envelope, and makes a fresh backup. Older backups still open only with the old code, and the UI says so.

### 4. Device loss: transferring authority and re-linking

A lost or stolen device may still hold the old keys, and anyone who gets past its lock can use them. Recovery therefore never relies on the old key alone. For each linked organization O, a new or restored device:

1. **Generates a fresh seed `K'_O`.** A restored `K_O` is never used again for new signatures.
2. **Signs a patient key-rotation object** `{ type: "patient-key-rotation", organizationId, subject, linkGeneration, oldKeyId, newPublicKey, issuedAt }` with `K'_O`, which proves possession.
   - If a seed came back from a backup, the app adds a signature with it. That signature is optional, historical evidence only.
   - A seed from an older backup may already be retired. It is never required, and it never replaces proofing.
3. **Re-proves identity at O.** O accepts the rotation **only together with fresh identity proofing**. A signature by an old key is never sufficient on its own.
   - **Re-link code.** Foundation refuses link codes for patients who are already linked. A clinician therefore issues a distinct **re-link code** after in-person proofing ([ADR-0007](./0007-interim-linking-and-key-directory.md) §2).
   - **Redemption gives the device what it needs to sign.** The device redeems the code before it signs the rotation object. O answers with the subject, the current `linkGeneration` and `oldKeyId`. This works with no backup or a stale one. O checks those values again when it consumes the code (step 4).
   - The code is bound to (O, subject, current link generation), single-use, stored hashed, and valid for 15 minutes.
   - Later the identity and linking ADR replaces this proofing step.
4. **O applies the rotation in one transaction, with its audit event.** That transaction holds the audit head, then the subject's link row `FOR UPDATE` ([ADR-0009](./0009-post-quantum-cryptography-and-canonicalization.md) §9). In it, O:
   - consumes the re-link code;
   - checks that `linkGeneration` and `oldKeyId` still name the current link and key. If not, it rejects the rotation, so two recoveries cannot race;
   - retires `K_O` from that moment. From then on, O accepts nothing signed by `K_O`, whatever `issuedAt` it claims. Key status at O when an object arrives is what counts, never the signer's timestamp ([ADR-0009](./0009-post-quantum-cryptography-and-canonicalization.md) §9);
   - revokes every device token for (O, subject);
   - signs a new link statement binding the subject to `K'_O`, and increments the link generation;
   - issues a new device token.

**Grants and restrictions that O had already accepted under `K_O`** stay valid, because they were valid when O accepted them. O keeps the signer and link generation it recorded on acceptance, and evaluates them against those ([ADR-0009](./0009-post-quantum-cryptography-and-canonicalization.md) §9). The patient can revoke or replace them from the new device with `K'_O`. O accepts consent changes for that subject signed by the subject's current key.

**Without a backup**, the same flow runs without the old-key signature. O resends its records through the feed from the beginning, and grants and restrictions that were already acknowledged survive on O's node. Pending changes and patient annotations are lost, as ADR-0002 already says.

**Remote kill.** The patient, or a clinician at the patient's request after proofing, can revoke a lost device's tokens at O straight away, before any new device is set up.

### 5. Relationship to earlier ADRs

- **[ADR-0006](./0006-node-persistence.md) §8** (organization keys in the database) is replaced by §1 when Phase 3 lands. ADR-0006 otherwise stays current.
- **[ADR-0007](./0007-interim-linking-and-key-directory.md)** stays **current**. When the phases land, points of it stop applying:
  - **§4** (one key per organization, no rotation) stops applying when Phase 3 lands (§1 here).
  - **§6** (no device recovery) stops applying when Phase 4 lands (§3 and §4 here).
  - **§2, §3 and §5** (link codes, device tokens, the pinned directory) remain in force, and §4 here builds on them.

  ADR-0007 will be marked superseded once the identity and linking ADR and the organization key distribution and trust ADR also replace those points.
- **[ADR-0002](./0002-patient-custody-and-sync.md)'s "Device loss" and "Key management" risks** are addressed by §3–§4 and §1. ADR-0002 is unchanged.

## Alternatives Considered

- **Organization keys in PostgreSQL, encrypted with a master key from an environment variable:** simple, but backups and environments leak together, and the master key is just another plaintext secret on the same host.
- **One custody model for every node (HSM only):** strongest, but out of reach for a solo practice. That would push small clinics to weaker, ad-hoc setups.
- **Platform cloud key sync (iCloud Keychain, Google backup) for patient keys:** convenient, but it makes the platform account the real custodian and recovery path for health-data authority.
- **Server-side escrow of patient keys on a node:** easy recovery, but the node could then sign grants as the patient, which breaks ADR-0003's patient-signed consent.
- **Passphrase-only recovery:** familiar, but human-chosen secrets are guessable offline from a stolen backup. A generated 256-bit code is the default.
- **Deriving per-organization keys from the recovery code:** no backup needed for keys, but the code becomes a permanent master key, and keys could not be made fresh after a loss (§4).
- **Asking for the passphrase at every backup:** blocks automatic backups. Encapsulating to a stored ML-KEM public key avoids it.
- **Social or threshold recovery (Shamir shares with trusted contacts):** may be added later as another way to hold `R`. It does not change the formats here.

## Consequences

### Positive
- No database backup contains a signing key, and hospitals can keep keys in their HSMs while small clinics still get hardware-sealed keys.
- Organization keys can rotate, and patients follow rotations cryptographically from the key they pinned.
- Patients can recover their whole wallet, including keys, records and attachments, from a backup that only they can decrypt and that resists harvest-now-decrypt-later.
- A stolen device cannot take over a patient's authority at an organization without fresh identity proofing.

### Trade-offs & Risks
- **Losing the recovery code with the device loses the wallet.** The organizations still hold their own records and acknowledged consent.
- **Biometric-gated unlock adds friction,** and a biometric change forces recovery-code entry.
- **Locked wallets cannot sync in the background,** so the first unlock after a long gap waits for a pull.
- **Unverified pieces.** KMS and HSM support for pure ML-DSA-87, native Argon2id on the device, and hybrid TLS on platform stacks are all unverified. Each is a gate before its phase ships.
- **Identity proofing stays as weak as link codes** until the identity ADR. Key rotation after device loss inherits that weakness.

## Follow-ups

- Phase 3: `OrgSigner` with the memory and sealed-file layers, drop `secret_key`, key metadata and rotation statements, and the KMS/PKCS#11 onboarding check.
- Phase 4: the DMK and `KeyVault` with biometric gating and auto-lock, the backup and restore implementation with format vectors, the local recovery envelope, native Argon2id, and patient key rotation at organizations.
- ADR: patient identity, linking and device recovery proofing (replaces ADR-0007 §2 and §3).
- ADR: organization key distribution and trust across nodes, including what survives a compromise (replaces ADR-0007 §5).
