import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { dirname, join } from "node:path";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { base64urlDecode, NodeId } from "@glanis/domain";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import type { OidcOptions } from "./auth/oidc";
import { OrgSignerMemoryLive } from "./crypto/org-signer-memory";
import { type KekSource, OrgSignerSealedFileLive } from "./crypto/org-signer-sealed-file";
import { driverOf, isPostgresUrl } from "./db/database";
import { type AppOptions, createAppRoutes } from "./http/app";
import { makeCoreLayer } from "./node";
import { sweepExpiredGrants } from "./services/consent";
import { sweepAuthState } from "./services/sessions";

const port = Number(process.env.PORT ?? 4000);
// Development mode (seeded tokens, token listing, loopback CORS, embedded database, dev keyfile) is strictly opt-in.
const dev = process.env.GLANIS_DEV === "1";
const sweepMs = Number(process.env.GLANIS_EXPIRY_SWEEP_MS ?? 30_000);
const nodeId = process.env.GLANIS_NODE_ID ?? "node-local";
const databaseUrl = process.env.DATABASE_URL ?? (dev ? "pglite://.data/node" : undefined);

if (!dev && !isPostgresUrl(databaseUrl)) {
  console.error("DATABASE_URL must be a postgres:// URL (set GLANIS_DEV=1 for a development node on PGlite)");
  process.exit(1);
}
// Production migrates as the owner role over its own connection, never as the serving role (ADR-0008 §8).
if (!dev && !process.env.MIGRATION_DATABASE_URL && process.env.GLANIS_SKIP_MIGRATIONS !== "1") {
  console.error(
    "Set MIGRATION_DATABASE_URL (owner role), or GLANIS_SKIP_MIGRATIONS=1 when migrations run as a release step",
  );
  process.exit(1);
}

/** Reads a 32-byte secret file, stored raw or as base64url text. */
function readSecretFile(path: string): Uint8Array {
  const raw = readFileSync(path);
  return raw.length === 32 ? new Uint8Array(raw) : base64urlDecode(raw.toString("utf8").trim());
}

function buildOrgSignerLayer() {
  const keyfilePath = process.env.GLANIS_KEYFILE_PATH;
  if (keyfilePath) {
    let kekSource: KekSource;
    if (process.env.GLANIS_KEK_FILE) {
      kekSource = { mode: "raw-kek", kek: readSecretFile(process.env.GLANIS_KEK_FILE) };
    } else if (process.env.GLANIS_KEYFILE_PASSPHRASE) {
      kekSource = { mode: "passphrase", passphrase: process.env.GLANIS_KEYFILE_PASSPHRASE };
    } else {
      console.error("GLANIS_KEYFILE_PATH requires GLANIS_KEK_FILE or GLANIS_KEYFILE_PASSPHRASE");
      process.exit(1);
    }
    // Only the keyfile's creation uses the recovery secret (the envelope, docs/deployment.md §4); it is not
    // read once the keyfile exists, so the secret can leave the host after the first start.
    const recoverySecretFile = process.env.GLANIS_RECOVERY_SECRET_FILE;
    const creating = !existsSync(keyfilePath);
    return OrgSignerSealedFileLive({
      path: keyfilePath,
      kekSource,
      ...(creating && recoverySecretFile ? { operatorRecoverySecret: readSecretFile(recoverySecretFile) } : {}),
    });
  }
  if (!dev) {
    console.error("Production requires GLANIS_KEYFILE_PATH (or a configured KMS/HSM OrgSigner, ADR-0010 §1)");
    process.exit(1);
  }
  // When dev uses a persistent database (e.g. default pglite://.data/node), persist dev signing keys
  // alongside it so restarts keep the same organization keys instead of losing them in memory.
  // Same classification as makeSqlLayer: postgres:// URLs, else a PGlite directory (with or without
  // pglite://); only an empty directory means an in-memory database.
  const pgliteDir = databaseUrl && !isPostgresUrl(databaseUrl) ? databaseUrl.replace(/^pglite:\/\//, "") : undefined;
  if (databaseUrl && (isPostgresUrl(databaseUrl) || pgliteDir)) {
    const devKeyfile = pgliteDir
      ? join(dirname(pgliteDir), "dev-org-keys.sealed.json")
      : ".data/dev-org-keys.sealed.json";
    const devKek = new Uint8Array(createHash("sha384").update("glanis-dev-only-kek/v1").digest().subarray(0, 32));
    return OrgSignerSealedFileLive({ path: devKeyfile, kekSource: { mode: "raw-kek", kek: devKek } });
  }
  return OrgSignerMemoryLive({ allowInMemory: true });
}

/**
 * Optional native Node 26 TLS 1.3 PQC server (ADR-0009 §5).
 * When `GLANIS_TLS_CERT` and `GLANIS_TLS_KEY` are set, enforces TLS 1.3 only,
 * `TLS_AES_256_GCM_SHA384`, and hybrid PQC key exchange groups with zero classical-only fallback.
 */
function buildServerLayer() {
  // Development serves seeded credentials. Keep both listener variants off LAN interfaces.
  const listen = dev ? { port, host: "127.0.0.1" } : { port };
  const certPath = process.env.GLANIS_TLS_CERT;
  const keyPath = process.env.GLANIS_TLS_KEY;
  const caPath = process.env.GLANIS_TLS_CA;
  const profileName = process.env.GLANIS_TLS_PROFILE;
  // Any TLS variable that is set, even to an empty string, selects TLS and goes through validation.
  if (certPath === undefined && keyPath === undefined && caPath === undefined && profileName === undefined) {
    return { scheme: "http", layer: NodeHttpServer.layer(createHttpServer, listen) };
  }
  // A partial TLS configuration never falls back to plaintext.
  if (!certPath || !keyPath) {
    console.error("TLS needs both GLANIS_TLS_CERT and GLANIS_TLS_KEY");
    process.exit(1);
  }
  if (profileName !== undefined && profileName !== "client" && profileName !== "node-to-node") {
    console.error('GLANIS_TLS_PROFILE must be "client" or "node-to-node"');
    process.exit(1);
  }
  const profile = profileName ?? "client";
  // Node-to-node and adapter peers authenticate with certificates from the private CA (mutual TLS).
  if (profile === "node-to-node" && !caPath) {
    console.error("The node-to-node TLS profile needs GLANIS_TLS_CA, the private CA its peers' certificates chain to");
    process.exit(1);
  }
  const tlsOptions = {
    cert: readFileSync(certPath),
    key: readFileSync(keyPath),
    ...(caPath ? { ca: readFileSync(caPath) } : {}),
    ...(profile === "node-to-node" ? { requestCert: true, rejectUnauthorized: true } : {}),
    minVersion: "TLSv1.3" as const,
    maxVersion: "TLSv1.3" as const,
    ciphers: "TLS_AES_256_GCM_SHA384",
    ecdhCurve: profile === "node-to-node" ? "SecP384r1MLKEM1024" : "SecP384r1MLKEM1024:X25519MLKEM768",
  };
  return { scheme: "https", layer: NodeHttpServer.layer(() => createHttpsServer(tlsOptions), listen) };
}

const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** OpenID Connect sign-in for the clinician web app (ADR-0008 §5), configured all-or-nothing. */
function buildOidcOptions(): OidcOptions | undefined {
  const issuer = process.env.GLANIS_OIDC_ISSUER;
  const clientId = process.env.GLANIS_OIDC_CLIENT_ID;
  const secretFile = process.env.GLANIS_OIDC_CLIENT_SECRET_FILE;
  const clientSecret = secretFile ? readFileSync(secretFile, "utf8").trim() : process.env.GLANIS_OIDC_CLIENT_SECRET;
  const redirectUri = process.env.GLANIS_OIDC_REDIRECT_URI;
  const configured = [issuer, clientId, clientSecret, redirectUri];
  if (configured.every((v) => !v)) return undefined;
  if (!issuer || !clientId || !clientSecret || !redirectUri) {
    console.error(
      "OIDC sign-in needs GLANIS_OIDC_ISSUER, GLANIS_OIDC_CLIENT_ID, GLANIS_OIDC_CLIENT_SECRET (or _FILE) and GLANIS_OIDC_REDIRECT_URI",
    );
    process.exit(1);
  }
  if (!dev && !redirectUri.startsWith("https://")) {
    console.error("GLANIS_OIDC_REDIRECT_URI must be an https:// URL");
    process.exit(1);
  }
  return {
    issuer,
    clientId,
    clientSecret,
    redirectUri,
    ...(process.env.GLANIS_OIDC_POST_LOGIN_URL ? { postLoginRedirect: process.env.GLANIS_OIDC_POST_LOGIN_URL } : {}),
    ...(process.env.GLANIS_OIDC_SCOPES ? { scopes: process.env.GLANIS_OIDC_SCOPES } : {}),
    // Plain-HTTP providers only for a local development IdP.
    allowInsecureHttp: dev,
  };
}

const server = buildServerLayer();

const minutes = (name: string) => {
  const value = process.env[name];
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    console.error(`${name} must be a positive number of minutes`);
    process.exit(1);
  }
  return n * 60 * 1000;
};

/** Each configured web origin in its canonical form (`https://clinic.example:443` -> `https://clinic.example`), as browsers send it. */
const webOrigins = list(process.env.GLANIS_WEB_ORIGINS).map((entry) => {
  let url: URL | undefined;
  try {
    url = new URL(entry);
  } catch {
    url = undefined;
  }
  const isOrigin =
    url !== undefined &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password &&
    url.pathname === "/" &&
    !url.search &&
    !url.hash &&
    !entry.endsWith("/");
  if (!isOrigin || url === undefined) {
    console.error(`GLANIS_WEB_ORIGINS lists exact origins (scheme://host[:port]), never * or a path: ${entry}`);
    process.exit(1);
  }
  return url.origin;
});
const oidc = buildOidcOptions();
// A production node trusts only configured origins for cookie sessions (no same-host fallback).
if (!dev && oidc && webOrigins.length === 0) {
  console.error("Set GLANIS_WEB_ORIGINS to the clinician web app's origin(s) (e.g. https://clinic.example)");
  process.exit(1);
}
const ttlMs = minutes("GLANIS_SESSION_TTL_MINUTES");
const idleMs = minutes("GLANIS_SESSION_IDLE_MINUTES");

const appOptions: AppOptions = {
  dev,
  corsOrigin: process.env.GLANIS_CORS_ORIGIN?.split(",") ?? (dev ? "*" : []),
  webOrigins,
  // Cookies are Secure everywhere except a development node on plain HTTP.
  secureCookies: !(dev && server.scheme === "http"),
  session: { ...(ttlMs ? { ttlMs } : {}), ...(idleMs ? { idleMs } : {}) },
  ...(oidc ? { oidc } : {}),
};

const coreLayer = makeCoreLayer({
  nodeId: NodeId.make(nodeId),
  databaseUrl,
  migrationDatabaseUrl: process.env.MIGRATION_DATABASE_URL,
  skipMigrations: process.env.GLANIS_SKIP_MIGRATIONS === "1",
  requireIsolatedRuntimeRole: !dev,
  orgSignerLayer: buildOrgSignerLayer(),
  seed: dev,
  app: appOptions,
});

const routesLayer = createAppRoutes(appOptions);

const SweeperLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.forkScoped(
      sweepExpiredGrants.pipe(
        Effect.tap((expired) => (expired.length ? Effect.log(`expired grants: ${expired.join(", ")}`) : Effect.void)),
        Effect.andThen(sweepAuthState),
        Effect.catchCause((cause) => Effect.logError("expiry sweep failed", cause)),
        Effect.repeat(Schedule.spaced(Duration.millis(sweepMs))),
      ),
    );
    yield* Effect.log(`Glanis node ${nodeId} listening on ${server.scheme}://localhost:${port} (${driverOf(sql)})`);
  }),
);

// Default request logging includes patient and record identifiers in URL paths. Keep access history in the audit chain.
const MainLive = Layer.merge(HttpRouter.serve(routesLayer, { disableLogger: true }), SweeperLive).pipe(
  Layer.provide(coreLayer),
  Layer.provide(server.layer),
);

NodeRuntime.runMain(Layer.launch(MainLive));
