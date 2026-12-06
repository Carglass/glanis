import { createServer } from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { createNode } from "./node";

const port = Number(process.env.PORT ?? 4000);
// Development mode (seeded tokens, token listing, open CORS, embedded database) is strictly opt-in.
const dev = process.env.GLANIS_DEV === "1";
const sweepMs = Number(process.env.GLANIS_EXPIRY_SWEEP_MS ?? 30_000);

if (!dev && !process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required (set GLANIS_DEV=1 for a development node)");
  process.exit(1);
}

const NodeLive = Layer.unwrap(
  Effect.gen(function* () {
    const node = yield* Effect.acquireRelease(
      Effect.promise(() =>
        createNode({
          nodeId: process.env.GLANIS_NODE_ID ?? "node-local",
          databaseUrl: process.env.DATABASE_URL ?? (dev ? "pglite://.data/node" : undefined),
          seed: dev,
          app: { dev, corsOrigin: process.env.GLANIS_CORS_ORIGIN?.split(",") ?? (dev ? "*" : []) },
        }),
      ),
      (node) => Effect.promise(() => node.close()),
    );
    yield* Effect.forkScoped(
      Effect.promise(() => node.sweep()).pipe(
        Effect.tap((expired) => (expired.length ? Effect.log(`expired grants: ${expired.join(", ")}`) : Effect.void)),
        Effect.catchCause((cause) => Effect.logError("expiry sweep failed", cause)),
        Effect.repeat(Schedule.spaced(Duration.millis(sweepMs))),
      ),
    );
    yield* Effect.log(`Glanis node ${node.deps.nodeId} listening on http://localhost:${port} (${node.deps.db.driver})`);
    return HttpRouter.serve(node.routes);
  }),
);

NodeRuntime.runMain(Layer.launch(NodeLive.pipe(Layer.provide(NodeHttpServer.layer(createServer, { port })))));
