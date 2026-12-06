import { type CryptoShape, NodeId } from "@glanis/domain";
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
  app: ReturnType<typeof createApp>;
  sweep(): Promise<string[]>;
  close(): Promise<void>;
}

/** Builds a node: database, migrations, optional development seed and the HTTP app. */
export async function createNode(config: NodeConfig): Promise<GlanisNode> {
  const db: Database = await createDatabase(config.databaseUrl);
  await migrate(db);
  const crypto = config.crypto ?? coreCrypto;
  await assertPostQuantumKeys(db);
  if (config.seed) await seedDevelopmentData(db, crypto);
  const deps: NodeDeps = { db, clock: config.clock ?? systemClock, nodeId: NodeId.make(config.nodeId), crypto };
  const app = createApp(deps, {
    dev: config.seed ?? false,
    corsOrigin: "*",
    ...config.app,
  });
  return { deps, app, sweep: () => sweepExpiredGrants(deps), close: () => db.close() };
}
