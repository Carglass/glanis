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

- `sign(organizationId, message)` returns a `Signature`;
- `keys(organizationId)` returns public keys with their status.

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
- **Auto-lock in the background.** After **30 seconds in the background** by default (configurable down to 0), and on explicit lock, the app:
  - closes the database connection;
  - drops the DMK and every derived key from memory.
- **No sync while locked.** Background sync does not run while the wallet is locked. Push notifications are opaque wake-ups (ADR-0002 §3), and the pull happens at the next unlock.

**Web target.** The development-only web build has no hardware key store. It keeps its "development build" banner and is not a supported way to hold keys.

### 3. Patient-controlled backup and recovery

**Recovery code.** When the wallet is set up, the app generates a **256-bit random recovery secret `R`** and shows it once as a grouped base32 recovery code. The patient writes it down, prints it or stores it in a password manager. The app never stores `R`.

**Recovery key pair.** It is derived from `R` once:

```
salt          = 16 random bytes
seed64        = Argon2id(R, salt, t = 3, m = 64 MiB, p = 4, length = 64)   // RFC 9106 second recommended setting
(rpk, rsk)    = ML-KEM-1024.KeyGen(seed64)
```

- **The device keeps only the public parts:** `rpk`, `salt` and the Argon2id parameters, never `rsk`. Because it holds `rpk`, it can make new backups at any time **without asking for the code**: each backup only encapsulates to `rpk`.
- **Argon2id runs twice in the wallet's life:** at setup and at restore.
- **Argon2id cost on the device.**
  - In the spike, at exactly these parameters (t = 3, m = 64 MiB, p = 4, 64-byte output), noble's pure-JS Argon2id took **15.5 s on the Hermes CLI** (desktop x86, bytecode), 666 ms in noble on Node, and 57 ms with `node:crypto` `argon2Sync`. All three outputs were byte-identical.
  - Phase 4 therefore adopts a native Argon2id implementation for the device, and must verify it against the vectors. Pure JS is only a fallback.
- **Why Argon2id at all.** `R` already has full entropy. Argon2id keeps the format safe if a patient-chosen passphrase is ever allowed, and since it runs only twice it costs little. Confidentiality still rests only on ML-KEM-1024 and AES-256-GCM ([ADR-0009](./0009-post-quantum-cryptography-and-canonicalization.md) §1).

**Backup file (`glanis-backup/v1`):**

```
header = { format: "glanis-backup/v1",
           kdf:  { alg: "argon2id", t, m, p, salt },
           kem:  { alg: "ML-KEM-1024", ciphertext },      // fresh encapsulation to rpk for every backup
           aead: { alg: "AES-256-GCM", chunkSize: 1 MiB },
           createdAt }
(ciphertext, ss) = ML-KEM-1024.Encapsulate(rpk)
key   = HKDF-SHA-384(ikm = ss, salt = SHA-384(JCS(header without kem.ciphertext)), info = "glanis/backup/v1", 32)
chunk i = AES-256-GCM(key, nonce = 0x00000000 || uint64be(i), aad = JCS(header) || uint64be(i) || lastFlag, plaintext chunk i)
```

- **Contents:** a manifest, every `KeyVault` seed with its organization and subject, a logical export of the wallet database, and the attachments. They are streamed in 1 MiB chunks, so large wallets never sit whole in memory.
- **Deterministic nonces are safe.** Every backup has a fresh encapsulation and therefore a fresh key.
- **The chunk AAD carries the header, the chunk index and a final-chunk flag.** Truncating, reordering or splicing chunks is therefore detected.
- **Where backups go is the patient's choice.** They can export the file through the platform file picker or share sheet (Files, Google Drive, iCloud Drive), or store it as an opaque blob on a linked node, which cannot decrypt it.
- **No platform auto-backup.** The SQLCipher database and the key files are excluded from iCloud backup and Android Auto Backup, so backups only ever happen in this format.

**Restoring.** The patient enters the recovery code. The app recomputes `rsk`, decapsulates, decrypts and checks every chunk, and imports everything into a new SQLCipher database under the new device's own DMK. Restoring data does **not** by itself restore authority at organizations (§4).

**Local recovery envelope.** The app also stores the DMK encapsulated to `rpk` in its private files, in the same format with a one-chunk payload. If a biometric change invalidates the DMK (§2), the recovery code unlocks the wallet on the same device without a backup file.

**Changing the recovery code.** The app generates a new `R` and recovery key pair, re-creates the envelope, and makes a fresh backup. Older backups still open only with the old code, and the UI says so.

### 4. Device loss: transferring authority and re-linking

A lost or stolen device may still hold the old keys, and anyone who gets past its lock can use them. Recovery therefore never relies on the old key alone. For each linked organization O, a new or restored device:

1. **Generates a fresh seed `K'_O`.** A restored `K_O` is never used again for new signatures.
2. **Signs a patient key-rotation object** `{ type: "patient-key-rotation", organizationId, subject, oldKeyId, newPublicKey, issuedAt }` with `K'_O`, which proves possession. If the old seed came back from a backup, it signs with `K_O` as well, which proves continuity.
3. **Re-proves identity at O.** O accepts the rotation **only together with fresh identity proofing**. Today that is a link code a clinician issues in person ([ADR-0007](./0007-interim-linking-and-key-directory.md) §2). Later it will be whatever the identity and linking ADR defines. A signature by the old key is never sufficient on its own.
4. **O applies the rotation in one transaction, with its audit event.** O:
   - retires `K_O` from that moment. From then on, O accepts nothing signed by `K_O`, whatever `issuedAt` it claims. Key status at O when an object arrives is what counts, never the signer's timestamp ([ADR-0009](./0009-post-quantum-cryptography-and-canonicalization.md) §9);
   - revokes every device token for (O, subject);
   - signs a new link statement binding the subject to `K'_O`;
   - issues a new device token.

**Grants and restrictions that O had already accepted under `K_O`** stay valid, because they were valid when O accepted them. The patient can revoke or replace them from the new device with `K'_O`. O accepts consent changes for that subject signed by the subject's current key.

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
