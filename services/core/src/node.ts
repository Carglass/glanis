import { type CryptoShape, NodeId } from "@glanis/domain";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import { type Clock, systemClock } from "./clock";
import { coreCrypto } from "./crypto/node";
import { createDatabase, type Database } from "./db/database";
import { migrate } from "./db/migrate";
import { type AppOptions, createApp } from "./http/app";
import { assertPostQuantumKeys } from "./repos/organizations";
import { seedDevelopmentData } from "./seed";
import { sweepExpiredGrants } from "./services/consent";
import type { NodeDeps } from "./services/context";

export interface NodeConfig {
  nodeId: string;
  databaseUrl?: string;
  clock?: Clock;
  crypto?: CryptoShape;
  seed?: boolean;
  app?: Partial<AppOptions>;
}

export interface GlanisNode {
  deps: NodeDeps;
  /** The node's routes, to serve with `HttpRouter.serve` (see `main.ts`). */
  routes: ReturnType<typeof createApp>;
  /** The same routes as an in-process web handler: tests call the node without opening a socket. */
  fetch: (request: Request) => Promise<Response>;
  sweep(): Promise<string[]>;
  close(): Promise<void>;
}

/** Builds a node: database, migrations, optional development seed and the HTTP routes. */
export async function createNode(config: NodeConfig): Promise<GlanisNode> {
  const db: Database = await createDatabase(config.databaseUrl);
  await migrate(db);
  const crypto = config.crypto ?? coreCrypto;
  await assertPostQuantumKeys(db);
  if (config.seed) await seedDevelopmentData(db, crypto);
  const deps: NodeDeps = { db, clock: config.clock ?? systemClock, nodeId: NodeId.make(config.nodeId), crypto };
  const routes = createApp(deps, { dev: config.seed ?? false, corsOrigin: "*", ...config.app });
  const web = HttpRouter.toWebHandler(routes.pipe(Layer.provide(HttpServer.layerServices)), { disableLogger: true });
  return {
    deps,
    routes,
    fetch: (request) => web.handler(request),
    sweep: () => sweepExpiredGrants(deps),
    async close() {
      await web.dispose();
      await db.close();
    },
  };
}
