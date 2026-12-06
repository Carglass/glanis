import { Crypto, type CryptoShape, NodeId } from "@glanis/domain";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { CryptoNodeLive } from "./crypto/node";
import { OrgSigner, type OrgSignerError, type OrgSignerShape } from "./crypto/org-signer";
import { OrgSignerMemoryLive } from "./crypto/org-signer-memory";
import { type DatabaseDriver, driverOf, makeSqlLayer } from "./db/database";
import { migrate } from "./db/migrate";
import { type AppOptions, type CoreServices, createAppRoutes } from "./http/app";
import { assertPostQuantumKeys, listOrganizations } from "./repos/organizations";
import { seedDevelopmentData } from "./seed";
import { sweepExpiredGrants } from "./services/consent";
import { NodeIdentity } from "./services/context";

export interface NodeConfig {
  readonly nodeId: string;
  /** Runtime database URL (app role in production, PGlite in dev/test). */
  readonly databaseUrl?: string;
  /**
   * Optional separate migration-owner database URL (ADR-0008 §8).
   * When set, schema migrations run on this connection before runtime services start;
   * when omitted, migrations run on `databaseUrl` unless `skipMigrations` is true.
   */
  readonly migrationDatabaseUrl?: string;
  /** Skip running migrations on boot (e.g. when migrations were already run by an owner role). */
  readonly skipMigrations?: boolean;
  /** Optional Effect `Clock` override (e.g. deterministic clock in tests). */
  readonly clock?: Clock.Clock;
  /** Optional `Crypto` layer override (defaults to `CryptoNodeLive`). */
  readonly cryptoLayer?: Layer.Layer<Crypto>;
  /**
   * Organization signing-key custody layer (`OrgSignerSealedFileLive`, KMS/HSM, or `OrgSignerMemoryLive`).
   * Defaults to `OrgSignerMemoryLive` ONLY when `dev` or `seed` is true; production must configure a custody layer.
   */
  readonly orgSignerLayer?: Layer.Layer<OrgSigner, OrgSignerError, Crypto>;
  readonly seed?: boolean;
  readonly app?: Partial<AppOptions>;
}

export interface GlanisNode {
  readonly nodeId: NodeId;
  readonly driver: DatabaseDriver;
  readonly runtime: ManagedRuntime.ManagedRuntime<CoreServices, SqlError | OrgSignerError>;
  /** Direct handle to the core `Crypto` service for tests/verification. */
  readonly crypto: CryptoShape;
  /** Direct handle to the `OrgSigner` service (never exposes private keys). */
  readonly orgSigner: OrgSignerShape;
  /** Runs any Effect program against this node's live services (including its `Clock`, `SqlClient`, `OrgSigner`). */
  readonly runEffect: <A, E>(effect: Effect.Effect<A, E, CoreServices>) => Promise<A>;
  /** The node's HTTP routes layer, ready for `HttpRouter.serve`. */
  readonly routes: ReturnType<typeof createAppRoutes>;
  /** In-process web handler: tests call the node without opening a socket. */
  readonly fetch: (request: Request) => Promise<Response>;
  /** Runs one pass of the grant-expiry sweeper using the node's `Clock` and `SqlClient`. */
  readonly sweep: () => Promise<string[]>;
  /** Gracefully shuts down the HTTP handler, runtime scope, and database pool. */
  readonly close: () => Promise<void>;
}

/**
 * Builds the core Effect service layer (`SqlClient | Crypto | OrgSigner | NodeIdentity`),
 * applies migrations (optionally via a dedicated owner connection, ADR-0008 §8), verifies
 * post-quantum keys, and optionally seeds development data.
 */
export function makeCoreLayer(config: NodeConfig): Layer.Layer<CoreServices, SqlError | OrgSignerError> {
  const cryptoLayer = config.cryptoLayer ?? CryptoNodeLive;
  const signerLayer = (
    config.orgSignerLayer ?? OrgSignerMemoryLive({ allowInMemory: Boolean(config.seed || config.app?.dev) })
  ).pipe(Layer.provide(cryptoLayer));
  const sqlLayer = makeSqlLayer(config.databaseUrl);
  const identityLayer = Layer.succeed(NodeIdentity, { nodeId: NodeId.make(config.nodeId) });

  const baseLayer = Layer.mergeAll(sqlLayer, cryptoLayer, signerLayer, identityLayer);

  const bootstrap = Layer.effectDiscard(
    Effect.gen(function* () {
      if (!config.skipMigrations) {
        if (config.migrationDatabaseUrl) {
          yield* migrate.pipe(Effect.provide(makeSqlLayer(config.migrationDatabaseUrl)));
        } else {
          yield* migrate;
        }
      }
      yield* assertPostQuantumKeys;
      if (config.seed) yield* seedDevelopmentData;
      // Fail fast on startup if any hosted organization in PostgreSQL has no matching active key in OrgSigner.
      const signer = yield* OrgSigner;
      const hosted = (yield* listOrganizations).filter((o) => o.hosted);
      for (const org of hosted) {
        const keys = yield* signer.keys(org.id);
        const active = keys.find((k) => k.status === "active");
        if (!active || active.publicKey !== org.publicKey) {
          return yield* Effect.die(
            new Error(
              `OrgSigner active key for hosted organization ${org.id} does not match database public_key ` +
                "(ensure the configured keyfile/KMS matches this database, or reset the development data directory).",
            ),
          );
        }
      }
    }),
  );

  const withClock = config.clock ? Layer.provide(baseLayer, Layer.succeed(Clock.Clock, config.clock)) : baseLayer;

  const full = Layer.merge(withClock, bootstrap.pipe(Layer.provide(withClock)));
  return config.clock ? Layer.provide(full, Layer.succeed(Clock.Clock, config.clock)) : full;
}

/** Builds a running node backed by an Effect `ManagedRuntime` and scoped graceful shutdown. */
export async function createNode(config: NodeConfig): Promise<GlanisNode> {
  const coreLayer = makeCoreLayer(config);
  const runtime = ManagedRuntime.make(coreLayer);

  const runEffect = <A, E>(effect: Effect.Effect<A, E, CoreServices>): Promise<A> => {
    const provided = config.clock ? Effect.provideService(effect, Clock.Clock, config.clock) : effect;
    return runtime.runPromise(provided);
  };

  let initialized = false;
  try {
    const { driver, crypto, orgSigner } = await runEffect(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const crypto = yield* Crypto;
        const orgSigner = yield* OrgSigner;
        return { driver: driverOf(sql), crypto, orgSigner };
      }),
    );
    initialized = true;

    const routes = createAppRoutes({ dev: config.seed ?? false, corsOrigin: "*", ...config.app });
    const baseContext = await runtime.context();
    const requestContext = config.clock ? Context.add(baseContext, Clock.Clock, config.clock) : baseContext;
    const providedServices = Layer.succeedContext(requestContext);

    const web = HttpRouter.toWebHandler(
      routes.pipe(Layer.provide(providedServices), Layer.provide(HttpServer.layerServices)),
      { disableLogger: true },
    );

    return {
      nodeId: NodeId.make(config.nodeId),
      driver,
      runtime,
      crypto,
      orgSigner,
      runEffect,
      routes,
      fetch: (request) => web.handler(request, requestContext),
      sweep: () => runEffect(sweepExpiredGrants),
      async close() {
        await web.dispose();
        await runtime.dispose();
      },
    };
  } catch (error) {
    if (!initialized) await runtime.dispose().catch(() => undefined);
    throw error;
  }
}
