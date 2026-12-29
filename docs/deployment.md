# Glanis Provider Node (`services/core`) Production Deployment Guide

This guide covers building and operating the Glanis Provider Node in production.

## 1. Production Build & OCI Image

Production runs the esbuild-bundled ESM artifact on **Node.js 26** without a TypeScript loader:

```sh
pnpm --filter @glanis/core build
# Produces services/core/dist/main.mjs and services/core/dist/migrations/
```

Build the non-root Node 26 OCI image from the repository root:

```sh
docker build -f services/core/Dockerfile -t glanis-core:latest .
# or with podman:
podman build -f services/core/Dockerfile -t glanis-core:latest .
```

The image has no `HEALTHCHECK`: a fixed probe cannot reach the built-in TLS listener, least of all under mutual TLS. Point the orchestrator's probe at `GET /v1/health` on the configured listener (or a TCP check on the port for the node-to-node profile).

The image runs as the unprivileged `node` user (UID 1000).

Without `GLANIS_DEV=1` the node refuses to start unless `DATABASE_URL` and an organization signing-key custody layer (`GLANIS_KEYFILE_PATH`) are configured. It stops gracefully on `SIGTERM`.

## 2. TLS 1.3 Post-Quantum Configuration

All application-layer objects use pure CNSA 2.0 (ML-DSA-87, ML-KEM-1024, SHA-384, AES-256-GCM). Transport TLS provides defense in depth and **fails closed** with no classical-only key exchange groups.

| Leg | TLS Version & Cipher | Key Exchange Groups (exact) | Certificates |
| --- | --- | --- | --- |
| **Node ↔ node / node ↔ adapter** | TLS 1.3, `TLS_AES_256_GCM_SHA384` | `SecP384r1MLKEM1024` on **both** ends | Private PKI ML-DSA-87 (or ECDSA P-384 until adapter TLS stacks support ML-DSA) |
| **Browser & mobile ↔ node** | TLS 1.3, `TLS_AES_256_GCM_SHA384` | `SecP384r1MLKEM1024:X25519MLKEM768` (**no classical-only groups**) | WebPKI ECDSA P-384 |

### Option A: Reverse Proxy (nginx with OpenSSL 3.5+)

```nginx
# Browser & mobile ingress
server {
    listen 443 ssl;
    http2 on;

    ssl_protocols TLSv1.3;
    ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384;
    ssl_ecdh_curve SecP384r1MLKEM1024:X25519MLKEM768;

    ssl_certificate     /etc/glanis/tls/client-fullchain.pem;
    ssl_certificate_key /etc/glanis/tls/client-privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:4000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
    }
}

# Node-to-node / adapter mTLS ingress (strict SecP384r1MLKEM1024 only)
server {
    listen 8443 ssl;
    http2 on;

    ssl_protocols TLSv1.3;
    ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384;
    ssl_ecdh_curve SecP384r1MLKEM1024;

    ssl_certificate        /etc/glanis/tls/node-cert.pem;
    ssl_certificate_key    /etc/glanis/tls/node-key.pem;
    ssl_client_certificate /etc/glanis/tls/private-ca.pem;
    ssl_verify_client      on;

    location / {
        proxy_pass http://127.0.0.1:4000;
    }
}
```

> **Important:** Node 26's default TLS client negotiates `X25519MLKEM768`. Every node-to-node and adapter TLS client MUST explicitly set `ecdhCurve: "SecP384r1MLKEM1024"`, `minVersion: "TLSv1.3"`, and `ciphers: "TLS_AES_256_GCM_SHA384"`.

### Option B: Built-in Node 26 TLS Listener

`services/core/dist/main.mjs` can terminate TLS 1.3 directly via Node 26's OpenSSL 3.5 stack:

```sh
# GLANIS_TLS_PROFILE: "client", or "node-to-node" for SecP384r1MLKEM1024 only
GLANIS_TLS_CERT=/etc/glanis/tls/cert.pem \
GLANIS_TLS_KEY=/etc/glanis/tls/key.pem \
GLANIS_TLS_PROFILE=client \
node dist/main.mjs
```

The `node-to-node` profile requires `GLANIS_TLS_CA=/etc/glanis/tls/private-ca.pem` and a client certificate issued by that CA (mutual TLS). The node refuses to start with a partial TLS configuration rather than fall back to plaintext.

> **Before releasing the Patient App:** hybrid key exchange in the iOS and Android platform TLS stacks has not been verified. The client profile never falls back to classical key exchange, so a phone without a common hybrid group cannot connect or sync. Verify that both platforms connect to the production ingress before each release.

## 3. PostgreSQL 19 Role Separation & Row-Level Security

Every tenant table forces row-level security, and pre-organization lookups run through `SECURITY DEFINER` functions owned by the `NOLOGIN` role `glanis_lookup`. Provision three roles before first boot:

```sql
-- 1. Lookup role (NOLOGIN, owns SECURITY DEFINER lookup functions only)
CREATE ROLE glanis_lookup NOLOGIN;

-- 2. Migration owner role (owns schema/tables, runs numbered migrations)
CREATE ROLE glanis_owner LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '<owner-password>';
-- SET lets migrations hand the lookup functions to glanis_lookup. INHERIT FALSE is required:
-- an inheriting member would also pass the lookup role's `USING (true)` policies and read every
-- organization's credentials and keys despite FORCE ROW LEVEL SECURITY (PostgreSQL 16+ syntax).
GRANT glanis_lookup TO glanis_owner WITH INHERIT FALSE, SET TRUE;

-- 3. Runtime application role (owns NO tables, NEVER superuser, NOBYPASSRLS)
CREATE ROLE glanis_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS
  PASSWORD '<app-password>';

CREATE DATABASE glanis OWNER glanis_owner;
\c glanis
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO glanis_app;
ALTER DEFAULT PRIVILEGES FOR ROLE glanis_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO glanis_app;
ALTER DEFAULT PRIVILEGES FOR ROLE glanis_owner IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO glanis_app;
```

Run migrations with `MIGRATION_DATABASE_URL` (as `glanis_owner`) and serve traffic with `DATABASE_URL` (as `glanis_app`):

```sh
export MIGRATION_DATABASE_URL="postgres://glanis_owner:<pw>@db:5432/glanis?sslmode=verify-full"
export DATABASE_URL="postgres://glanis_app:<pw>@db:5432/glanis?sslmode=verify-full"
```

For a database certificate issued by a private CA, add `&sslrootcert=/etc/glanis/db-ca.pem` to both URLs; the node passes that CA to the driver and keeps certificate and host name verification on.

A production node refuses to start without `MIGRATION_DATABASE_URL` (or `GLANIS_SKIP_MIGRATIONS=1` when migrations run as a release step), and refuses to serve as a role that row-level security does not bind (a superuser, a `BYPASSRLS` role or a table owner).

## 4. Organization Signing-Key Custody

**PostgreSQL NEVER stores organization private keys.** The node refuses to start if the configured custody layer does not hold every hosted organization's active key.

Development nodes (`GLANIS_DEV=1`) with a persistent database keep their organization keys in `dev-org-keys.sealed.json` next to the data directory, sealed under a fixed development-only KEK, so a restart keeps signing with the same keys. Deleting the data directory resets both.

**Key rotation** has no HTTP or operator entry point yet.

### Small-Clinic Tier (`OrgSignerSealedFile`)

Keep the sealed keyfile **outside** PostgreSQL's data directory (e.g. `/var/lib/glanis/keys/org-keys.sealed.json`, mode `0600`). Exactly one node process may use a keyfile at a time: the signer keeps the keyfile in memory and rewrites it whole, so a second process on the same file would overwrite the first one's keys. Run one node per keyfile, and stop the node before you restore or recover its keyfile.

- **With TPM 2.0 (recommended):** seal the 32-byte KEK to the host TPM with `systemd-creds`:
  ```sh
  openssl rand 32 | systemd-creds encrypt --with-key=tpm2 --name=kek - /etc/glanis/kek.cred
  ```
  Load it in the unit with `LoadCredentialEncrypted=kek:/etc/glanis/kek.cred` (the name must match the one embedded by `--name=kek`), set `GLANIS_KEK_FILE=%d/kek` (the decrypted `$CREDENTIALS_DIRECTORY/kek`) and `GLANIS_KEYFILE_PATH=/var/lib/glanis/keys/org-keys.sealed.json`.
- **Without a TPM:** set `GLANIS_KEYFILE_PATH` and provide `GLANIS_KEYFILE_PASSPHRASE` (Argon2id `t=3, m=64 MiB, p=4`).
- **Operator recovery on replacement hardware:** generate a 256-bit offline recovery secret `R_op` (`openssl rand 32`, printed or split between two custodians) and point `GLANIS_RECOVERY_SECRET_FILE` at it for the **first** start. That start creates the keyfile with a `glanis-kek-envelope/v1` recovery envelope (`ML-KEM-1024 + AES-256-GCM + Argon2id`). The secret is read only when the keyfile is created, so remove it from the host afterwards. Before relying on a keyfile backup, check that the saved `R_op` recovers it, without changing the file: `node dist/recover-keyfile.mjs --check <backup>/org-keys.sealed.json <r_op-file>` (in the image, as below). This works for TPM and passphrase keyfiles alike.

  To restore on a replacement host, put the keyfile backup in place and run the recovery command from the same image. The image runs as `node` (UID 1000), which must be able to rewrite the keyfile directory and read `R_op`; `/run` is a tmpfs, so neither `R_op` nor the KEK touches the disk. Run these steps as root; rootful Podman maps the container's UID 1000 to host UID 1000. Root has its own image storage, so first build the image as root (`podman build -f services/core/Dockerfile -t glanis-core:latest .`, as in §1), or copy it from the storage of the user who built it by running, as that user (not as root), `podman save glanis-core:latest | sudo podman load`:
  ```sh
  install -d -m 0700 -o 1000 -g 1000 /var/lib/glanis/keys /run/glanis
  chown 1000:1000 /var/lib/glanis/keys/org-keys.sealed.json && chmod 0600 /var/lib/glanis/keys/org-keys.sealed.json
  install -m 0400 -o 1000 -g 1000 /media/r_op/r_op.bin /run/glanis/r_op.bin   # from the offline media
  podman run --rm -v /var/lib/glanis/keys:/keys -v /run/glanis:/work glanis-core \
    node dist/recover-keyfile.mjs /keys/org-keys.sealed.json /work/r_op.bin /work/kek.bin
  systemd-creds encrypt --with-key=tpm2 --name=kek /run/glanis/kek.bin /etc/glanis/kek.cred
  shred -u /run/glanis/kek.bin /run/glanis/r_op.bin
  ```
  With rootless Podman instead, run `podman run` as a host user whose UID and GID are 1000 and add `--userns=keep-id:uid=1000,gid=1000`, so the container's `node` user is that host user (otherwise UID 1000 maps to a subordinate UID that cannot open the `0700` directories).

  The command rewrites the keyfile for an external KEK, so the node starts with `GLANIS_KEK_FILE` as above and signs with the same organization keys. If it is interrupted, run it again. If it refuses an existing `kek.bin`, that file is not this keyfile's KEK: remove it with `shred -u` and run the command again.

### Hospital Tier (`ExternalSignerBackend` — KMS / PKCS#11 HSM)

Implement `ExternalSignerBackend` (`services/core/src/crypto/org-signer-kms.ts`) and run `verifyExternalSignerOnboarding(backend, coreCrypto)` to confirm pure ML-DSA-87 signing with an empty FIPS 204 context string before onboarding.

## 5. PostgreSQL Backup & Restore

Database backups contain **zero signing keys** and are backed up independently of the sealed keyfile. Back up the keyfile separately (below).

### Backup role

Every tenant table forces row-level security, so a backup must run as a role that bypasses it. Use a dedicated read-only role, never the application or owner role:

```sql
CREATE ROLE glanis_backup LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '<backup-password>';
GRANT pg_read_all_data TO glanis_backup;
```

### Scripted logical backup and restore (restore-tested in CI)

`scripts/db/backup.sh` writes an archive readable by its owner only and refuses one whose schema has a column with a known key-material name. It leaves sign-in state out, so clinicians sign in again after a restore. `scripts/db/restore.sh` restores an archive into a **fresh, empty** database. Each script's header describes what it does.

```sh
# Back up (as glanis_backup)
scripts/db/backup.sh "postgres://glanis_backup:<pw>@db:5432/glanis?sslmode=verify-full" /backups/glanis-$(date +%Y%m%dT%H%M).dump

# Restore: provision the roles of §3 on the target cluster first (roles are cluster-wide and not in
# the archive), create an empty database owned by glanis_owner, then restore as a superuser so owners,
# grants, row-level security and the glanis_lookup functions come back exactly.
psql "$ADMIN_URL" -c "CREATE DATABASE glanis OWNER glanis_owner"
scripts/db/restore.sh /backups/glanis-20261207T0300.dump "postgres://postgres:<pw>@db:5432/glanis?sslmode=verify-full"
```

The client tools must be at least as new as the server. When the host's `pg_dump` is older than PostgreSQL 19, set `GLANIS_PG_CLIENT_IMAGE=postgres:19` (and `CONTAINER_RUNTIME=podman` if needed) to run them from the server's image; `scripts/db/_pg.sh` lists what the container sees.

**Keep the restored node offline until access changes have been reconciled.** Both logical and physical restores roll back device revocations, patient key rotations, consent changes and link-code consumption to the recovery point. A valid signature or audit chain at that point cannot reveal later changes. Recover through the latest trusted WAL where possible. Compare the recovered state with independent records of subsequent changes. Revoke affected device credentials and grants, re-establish links through patient proofing, and invalidate or let outstanding link codes expire before serving traffic. If the gap cannot be reconciled, keep affected access disabled.

Start the node with the **same organization keyfile** (§4). Physical restores also require the session cleanup below.

CI restore-tests this procedure with `pnpm db:backup-restore-check`; `services/core/src/ops/backup-restore-check.ts` describes what it verifies. Run it locally against a disposable cluster: `ADMIN_DATABASE_URL=postgres://postgres:glanis@localhost:55432/postgres pnpm db:backup-restore-check`.

### Continuous archiving (point-in-time recovery)

For recovery to a point in time, also take physical base backups with WAL archiving (pgBackRest, or `pg_basebackup` plus `archive_command`). They are cluster-level and restore whole clusters, roles included; the logical archive above is the portable, per-database copy that CI restore-tests.

Unlike the logical archive, a physical backup holds sign-in state as it was at that moment: sessions that were signed out or expired since come back live. After any physical or point-in-time recovery, and **before** the node accepts traffic, clear it so every clinician signs in again:

```sh
psql "postgres://postgres:<pw>@db:5432/glanis?sslmode=verify-full" -c 'TRUNCATE clinician_sessions, oidc_login_states'
```

```sh
pg_basebackup -h db -U glanis_replication -D /backups/base-$(date +%Y%m%d) -Ft -z -X stream -P
```

### Keyfile backups

Always back up `/var/lib/glanis/keys/org-keys.sealed.json` (including its `glanis-kek-envelope/v1` recovery envelope) separately from PostgreSQL backups, and periodically test restoring both onto an isolated host using `R_op`.

## 6. Clinician Web Sign-In (OIDC Backend-for-Frontend)

The node is the clinician web app's OpenID Connect **confidential client** (`client_secret_basic`); the browser holds only the node's session cookie. Serve the web app's static assets and `/v1` from the **same origin** (for example through the reverse proxy of §2), and register `https://<web-origin>/v1/auth/oidc/callback` as the redirect URI.

| Variable | Meaning |
| --- | --- |
| `GLANIS_WEB_ORIGINS` | Comma-separated exact origins of the web app (`https://clinic.example`). Required with OIDC. Never `*`. |
| `GLANIS_OIDC_ISSUER` | The provider's issuer identifier, exactly as its discovery document states it (HTTPS). |
| `GLANIS_OIDC_CLIENT_ID`, `GLANIS_OIDC_CLIENT_SECRET` (or `GLANIS_OIDC_CLIENT_SECRET_FILE`) | Client credentials. |
| `GLANIS_OIDC_REDIRECT_URI` | `https://<web-origin>/v1/auth/oidc/callback`. |
| `GLANIS_OIDC_POST_LOGIN_URL` | Where the browser lands after sign-in. Never taken from the request. |
| `GLANIS_OIDC_SCOPES` | Space-separated scopes. |
| `GLANIS_SESSION_TTL_MINUTES`, `GLANIS_SESSION_IDLE_MINUTES` | Absolute lifetime and idle timeout of a session. |

Every sign-in requires the provider to authenticate the user afresh, judged by the ID token's `auth_time`: keep the node's and the provider's clocks synchronized (NTP).

Any proxy in front of the node must pass the browser's `Origin` header unchanged and allow the web app's `x-glanis-session` header: cookie-authenticated writes, and requests the browser marks as cross-origin, need an `Origin` listed in `GLANIS_WEB_ORIGINS`. Keep raw request URLs out of proxy logs because paths can identify patients and the OIDC callback query contains a code.

Map each provider identity to a clinician account by setting `clinicians.oidc_issuer` and `clinicians.oidc_subject` (the ID token's `iss` and `sub`). An identity mapped to no active account is refused (`/?signin_error=unknown_account`).

Non-browser callers (scripts, adapters' operators, tests) keep using bearer tokens; they are not ambient credentials and skip the `Origin` check.

Development nodes (`GLANIS_DEV=1`) listen on loopback only and accept only loopback Host names. Use local port forwarding for device development. Never expose a seeded node through a public proxy.
