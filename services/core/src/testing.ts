import type { AddressInfo } from "node:net";
import { createClient } from "@glanis/api-contract";
import { serve } from "@hono/node-server";
import pg from "pg";
import { ManualClock } from "./clock";
import { createNode, type GlanisNode } from "./node";

/**
 * Starts a seeded node on a random port. With TEST_DATABASE_URL set, it runs
 * against that PostgreSQL in a fresh schema; otherwise on in-memory PGlite.
 */
export async function startTestNode(start = "2026-06-01T09:00:00.000Z") {
  const clock = new ManualClock(start);
  let databaseUrl: string | undefined;
  let dropSchema: (() => Promise<void>) | undefined;
  const base = process.env.TEST_DATABASE_URL;
  if (base) {
    const schema = `t_${Math.random().toString(36).slice(2, 10)}`;
    const admin = new pg.Client({ connectionString: base });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.end();
    const sep = base.includes("?") ? "&" : "?";
    databaseUrl = `${base}${sep}options=${encodeURIComponent(`-c search_path=${schema}`)}`;
    dropSchema = async () => {
      const c = new pg.Client({ connectionString: base });
      await c.connect();
      await c.query(`DROP SCHEMA ${schema} CASCADE`);
      await c.end();
    };
  }
  const node: GlanisNode = await createNode({ nodeId: "node-test", databaseUrl, clock, seed: true });
  const server = serve({ fetch: node.app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    node,
    clock,
    url,
    clinician: (token: string) => createClient({ baseUrl: url, token }),
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await node.close();
      await dropSchema?.();
    },
  };
}

export type TestNode = Awaited<ReturnType<typeof startTestNode>>;
