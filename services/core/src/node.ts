import { Crypto, type CryptoShape, NodeId } from "@glanis/domain";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { CryptoNodeLive } from "./crypto/node";
import { OrgSigner, type OrgSignerError, type OrgSignerShape } from "./crypto/org-signer";
import { OrgSignerMemoryLive } from "./crypto/org-signer-memory";
import { type DatabaseDriver, driverOf, makeSqlLayer } from "./db/database";
import { migrate } from "./db/migrate";
import { type CoreServices, createAppRoutes } from "./http/app";
import type { AppOptions } from "./http/options";
import { activeOrganizationKeyId, listOrganizations } from "./repos/organizations";
import { rowsOf } from "./repos/rows";
import { seedDevelopmentData } from "./seed";
import { sweepExpiredGrants } from "./services/consent";
import { NodeIdentity, nowIso, orgRead } from "./services/context";
import { LabGateway, type LabGatewayShape } from "./services/lab-gateway";
import { StarterTerminology, type TerminologyProvider } from "./terminology/search";

export interface NodeConfig {
  readonly nodeId: string;
  /** Runtime database URL (app role in production, PGlite in dev/test). */
  readonly databaseUrl?: string | undefined;
  /**
   * Optional separate migration-owner database URL.
   * When set, schema migrations run on this connection before runtime services start;
   * when omitted, migrations run on `databaseUrl` unless `skipMigrations` is true.
   */
  readonly migrationDatabaseUrl?: string | undefined;
  /** In-memory PGlite only: start from this `dumpDataDir` archive instead of running `initdb`. */
  readonly pgliteSnapshot?: Blob | undefined;
  /** Skip running migrations on boot (e.g. when migrations were already run by an owner role). */
  readonly skipMigrations?: boolean;
  /**
   * Refuse to serve on PostgreSQL unless the runtime role is subject to row-level security: not a
   * superuser, without `BYPASSRLS`, and owning no table in its schema. On in production.
   */
  readonly requireIsolatedRuntimeRole?: boolean;
  /** Optional Effect `Clock` override (e.g. deterministic clock in tests). */
  readonly clock?: Clock.Clock;
  /** Optional `Crypto` layer override. */
  readonly cryptoLayer?: Layer.Layer<Crypto>;
  /**
   * Organization signing-key custody layer (`OrgSignerSealedFileLive`, KMS/HSM, or `OrgSignerMemoryLive`).
   * Defaults to `OrgSignerMemoryLive` ONLY when `dev` or `seed` is true; production must configure a custody layer.
   */
  readonly orgSignerLayer?: Layer.Layer<OrgSigner, OrgSignerError, Crypto>;
  /** Coded-concept search; defaults to the bundled starter catalog. */
  readonly terminologyLayer?: Layer.Layer<TerminologyProvider>;
  /** The connected laboratory. Without one, orders are placed and tracked but nothing is sent. */
  readonly labGateway?: LabGatewayShape;
  readonly seed?: boolean;
  readonly app?: Partial<AppOptions>;
}

export interface GlanisNode {
  readonly driver: DatabaseDriver;
  /** Direct handle to the core `Crypto` service for tests/verification. */
  readonly crypto: CryptoShape;
  /** Direct handle to the `OrgSigner` service (never exposes private keys). */
  readonly orgSigner: OrgSignerShape;
  /** Runs any Effect program against this node's live services (including its `Clock`, `SqlClient`, `OrgSigner`). */
  readonly runEffect: <A, E>(effect: Effect.Effect<A, E, CoreServices>) => Promise<A>;
  /** In-process web handler: tests call the node without opening a socket. */
  readonly fetch: (request: Request) => Promise<Response>;
  /** Runs one pass of the grant-expiry sweeper using the node's `Clock` and `SqlClient`. */
  readonly sweep: () => Promise<string[]>;
  /** Gracefully shuts down the HTTP handler, runtime scope, and database pool. */
  readonly close: () => Promise<void>;
}

/**
 * Builds the core Effect service layer (`CoreServices`),
 * applies migrations (optionally via a dedicated owner connection), and
 * optionally seeds development data.
 */
export function makeCoreLayer(config: NodeConfig): Layer.Layer<CoreServices, SqlError | OrgSignerError> {
  const cryptoLayer = config.cryptoLayer ?? CryptoNodeLive;
  const signerLayer = (
    config.orgSignerLayer ?? OrgSignerMemoryLive({ allowInMemory: Boolean(config.seed || config.app?.dev) })
  ).pipe(Layer.provide(cryptoLayer));
  const sqlLayer = makeSqlLayer(config.databaseUrl, config.pgliteSnapshot);
  const identityLayer = Layer.succeed(NodeIdentity, { nodeId: NodeId.make(config.nodeId) });

  const terminologyLayer = config.terminologyLayer ?? StarterTerminology;
  const labLayer = Layer.succeed(LabGateway, config.labGateway);
  const baseLayer = Layer.mergeAll(sqlLayer, cryptoLayer, signerLayer, identityLayer, terminologyLayer, labLayer);

  const bootstrap = Layer.effectDiscard(
    Effect.gen(function* () {
      if (!config.skipMigrations) {
        if (config.migrationDatabaseUrl) {
          // The owner connection closes as soon as the migrations have run: the serving layers never hold it.
          // @effect-diagnostics-next-line strictEffectProvide:off
          yield* migrate.pipe(Effect.provide(makeSqlLayer(config.migrationDatabaseUrl)));
        } else {
          yield* migrate;
        }
      }
      if (config.requireIsolatedRuntimeRole) yield* assertIsolatedRuntimeRole;
      if (config.seed) yield* seedDevelopmentData;
      // Custody follows the database's committed active key for every hosted organization. A rotation
      // stopped between its custody change and its database commit is rolled back here; a custody layer
      // that does not hold the key (another keyfile or KMS) stops the node. An organization whose active
      // key was revoked without a successor has none: it cannot sign, and the others are still served.
      const signer = yield* OrgSigner;
      const at = yield* nowIso;
      const hosted = (yield* listOrganizations).filter((o) => o.hosted);
      for (const org of hosted) {
        const committed = yield* orgRead(org.id, activeOrganizationKeyId(org.id));
        if (committed === undefined) {
          yield* Effect.logWarning(`hosted organization ${org.id} has no active signing key; it cannot sign`);
          continue;
        }
        const keys = yield* signer.keys(org.id);
        if (keys.find((k) => k.status === "active")?.keyId === committed) continue;
        // A revocation that custody recorded but the database rolled back: custody fails closed for this
        // organization, which cannot sign until the revocation is retried; the others are still served.
        if (keys.find((k) => k.keyId === committed)?.status === "revoked") {
          yield* Effect.logWarning(
            `hosted organization ${org.id}: custody revoked its active key ${committed}; retry the revocation`,
          );
          continue;
        }
        yield* signer
          .activate(org.id, committed, at)
          .pipe(
            Effect.catch((cause) =>
              Effect.die(
                new Error(
                  `OrgSigner does not hold the active key of hosted organization ${org.id} ` +
                    "(ensure the configured keyfile/KMS matches this database, or reset the development data directory).",
                  { cause },
                ),
              ),
            ),
          );
      }
    }),
  );

  const withClock = config.clock ? Layer.provide(baseLayer, Layer.succeed(Clock.Clock, config.clock)) : baseLayer;

  const full = Layer.merge(withClock, bootstrap.pipe(Layer.provide(withClock)));
  return config.clock ? Layer.provide(full, Layer.succeed(Clock.Clock, config.clock)) : full;
}

const runtimeRoleRows = rowsOf({
  name: Schema.String,
  superuser: Schema.Boolean,
  bypassrls: Schema.Boolean,
  resolved: Schema.Boolean,
  owned: Schema.Int,
  lookup: Schema.Boolean,
  unprotected: Schema.NullOr(Schema.String),
});

/** Fails unless the runtime PostgreSQL role is held to the row-level security policies. */
const assertIsolatedRuntimeRole = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (driverOf(sql) !== "postgres") return;
  // Ownership is checked in the schema the Glanis tables actually resolve to, and covers roles whose
  // privileges the runtime role inherits.
  const [role] = runtimeRoleRows(
    yield* sql`
    SELECT r.rolname AS name, r.rolsuper AS superuser, r.rolbypassrls AS bypassrls,
           to_regclass('organizations') IS NOT NULL AS resolved,
           (SELECT count(*)::int FROM pg_class c
             WHERE c.relkind IN ('r', 'p')
               AND c.relnamespace = (SELECT relnamespace FROM pg_class WHERE oid = to_regclass('organizations'))
               AND pg_has_role(current_user, c.relowner, 'USAGE')) AS owned,
           (SELECT c.relname FROM pg_class c
             WHERE c.relkind IN ('r','p')
               AND c.relnamespace = (SELECT relnamespace FROM pg_class WHERE oid = to_regclass('organizations'))
               AND (c.relname = 'organizations' OR EXISTS (
                 SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped))
               AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
             LIMIT 1) AS unprotected,
           EXISTS (SELECT 1 FROM pg_roles l
                    WHERE l.rolname = 'glanis_lookup' AND pg_has_role(current_user, l.oid, 'MEMBER')) AS lookup
      FROM pg_roles r WHERE r.rolname = current_user`,
  );
  if (role?.unprotected) {
    return yield* Effect.die(
      new Error(`Tenant table ${role.unprotected} requires ENABLE and FORCE ROW LEVEL SECURITY`),
    );
  }
  if (!role || role.superuser || role.bypassrls || !role.resolved || role.owned > 0 || role.lookup) {
    return yield* Effect.die(
      new Error(
        `The runtime database role ${role?.name ?? "(unknown)"} is not subject to row-level security ` +
          "(it is a superuser, has BYPASSRLS, owns tables, or is a member of glanis_lookup). Serve as the application role and migrate through " +
          "MIGRATION_DATABASE_URL (docs/deployment.md).",
      ),
    );
  }
});

/** Builds a running node backed by an Effect `ManagedRuntime` and scoped graceful shutdown. */
export async function createNode(config: NodeConfig): Promise<GlanisNode> {
  const coreLayer = makeCoreLayer(config);
  const runtime = ManagedRuntime.make(coreLayer);

  const runEffect = <A, E>(effect: Effect.Effect<A, E, CoreServices>): Promise<A> => {
    const provided = config.clock ? Effect.provideService(effect, Clock.Clock, config.clock) : effect;
    return runtime.runPromise(provided);
  };

  try {
    const { driver, crypto, orgSigner } = await runEffect(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const crypto = yield* Crypto;
        const orgSigner = yield* OrgSigner;
        return { driver: driverOf(sql), crypto, orgSigner };
      }),
    );

    const routes = createAppRoutes({ dev: config.seed ?? false, corsOrigin: "*", ...config.app });
    const baseContext = await runtime.context();
    const requestContext = config.clock ? Context.add(baseContext, Clock.Clock, config.clock) : baseContext;
    const providedServices = Layer.succeedContext(requestContext);

    const web = HttpRouter.toWebHandler(
      routes.pipe(Layer.provide(providedServices), Layer.provide(HttpServer.layerServices)),
      { disableLogger: true },
    );

    return {
      driver,
      crypto,
      orgSigner,
      runEffect,
      fetch: (request) => web.handler(request, requestContext),
      sweep: () => runEffect(sweepExpiredGrants),
      async close() {
        await web.dispose();
        await runtime.dispose();
      },
    };
  } catch (error) {
    await runtime.dispose().catch(() => undefined);
    throw error;
  }
}
