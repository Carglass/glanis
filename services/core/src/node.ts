import { type Clock, systemClock } from "./clock";
import { createDatabase, type Database } from "./db/database";
import { migrate } from "./db/migrate";
import { type AppOptions, createApp } from "./http/app";
import { seedDevelopmentData } from "./seed";
import { sweepExpiredGrants } from "./services/consent";
import type { NodeDeps } from "./services/context";

export interface NodeConfig {
  nodeId: string;
  databaseUrl?: string;
  clock?: Clock;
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
  if (config.seed) await seedDevelopmentData(db);
  const deps: NodeDeps = { db, clock: config.clock ?? systemClock, nodeId: config.nodeId };
  const app = createApp(deps, {
    dev: config.seed ?? false,
    validateResponses: true,
    corsOrigin: "*",
    ...config.app,
  });
  return { deps, app, sweep: () => sweepExpiredGrants(deps), close: () => db.close() };
}
