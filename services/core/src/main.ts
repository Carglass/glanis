import { serve } from "@hono/node-server";
import { createNode } from "./node";

const port = Number(process.env.PORT ?? 4000);
const dev = process.env.GLANIS_DEV === "1" || process.env.NODE_ENV !== "production";
const sweepMs = Number(process.env.GLANIS_EXPIRY_SWEEP_MS ?? 30_000);

if (!dev && !process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required in production");
  process.exit(1);
}

const node = await createNode({
  nodeId: process.env.GLANIS_NODE_ID ?? "node-local",
  databaseUrl: process.env.DATABASE_URL ?? (dev ? "pglite://.data/node" : undefined),
  seed: dev,
  app: {
    dev,
    validateResponses: dev,
    corsOrigin: process.env.GLANIS_CORS_ORIGIN?.split(",") ?? (dev ? "*" : []),
  },
});

const timer = setInterval(() => {
  node.sweep().then(
    (expired) => expired.length && console.log(`expired grants: ${expired.join(", ")}`),
    (err) => console.error("expiry sweep failed", err),
  );
}, sweepMs);

const server = serve({ fetch: node.app.fetch, port }, (info) => {
  console.log(`Glanis node ${node.deps.nodeId} listening on http://localhost:${info.port} (${node.deps.db.driver})`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    clearInterval(timer);
    server.close();
    void node.close().then(() => process.exit(0));
  });
}
