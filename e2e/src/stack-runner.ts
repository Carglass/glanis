import { once } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";
import { buffer } from "node:stream/consumers";
import type * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { createNode, type GlanisNode } from "../../services/core/src/node";
import { CLINICIAN_DIST, PATIENT_WEB_DIST } from "./global-setup";

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

/**
 * Effect Clock anchored at a chosen start instant while ticking forward in real time.
 * Keeps scheduling tests deterministic (never fails near 23:40 UTC) without freezing timers.
 */
class TickingOffsetClock implements Clock.Clock {
  private readonly offsetMs: number;

  constructor(startIso: string) {
    this.offsetMs = Date.parse(startIso) - Date.now();
  }

  currentTimeMillisUnsafe(): number {
    return Date.now() + this.offsetMs;
  }

  readonly currentTimeMillis: Effect.Effect<number> = Effect.sync(() => this.currentTimeMillisUnsafe());

  currentTimeNanosUnsafe(): bigint {
    return BigInt(this.currentTimeMillisUnsafe()) * 1_000_000n;
  }

  readonly currentTimeNanos: Effect.Effect<bigint> = Effect.sync(() => this.currentTimeNanosUnsafe());

  monotonicTimeNanosUnsafe(): bigint {
    return process.hrtime.bigint();
  }

  readonly monotonicTimeNanos: Effect.Effect<bigint> = Effect.sync(() => this.monotonicTimeNanosUnsafe());

  sleep(duration: Duration.Duration): Effect.Effect<void> {
    return Effect.promise(() => new Promise((r) => setTimeout(r, Duration.toMillis(duration))));
  }
}

async function handleNodeRequest(node: GlanisNode, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const body = await buffer(req);
    const response = await node.fetch(
      new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method ?? "GET",
        headers: req.headers as Record<string, string>,
        ...(body.length > 0 ? { body: new Uint8Array(body) } : {}),
      }),
    );
    res.statusCode = response.status;
    res.setHeaders(response.headers);
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    res.statusCode = 500;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end(error instanceof Error ? error.message : String(error));
  }
}

function serveStatic(distDir: string, req: IncomingMessage, res: ServerResponse): void {
  const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  const decoded = decodeURIComponent(pathname).replace(/^\/+/, "");
  const candidate = resolve(distDir, decoded);
  const rootPrefix = `${distDir}${sep}`;
  let target = resolve(distDir, "index.html");
  if (candidate.startsWith(rootPrefix) && existsSync(candidate) && statSync(candidate).isFile()) {
    target = candidate;
  }
  const contentType = MIME_TYPES[extname(target)] ?? "application/octet-stream";
  res.statusCode = 200;
  res.setHeader("content-type", contentType);
  res.end(readFileSync(target));
}

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

async function main(): Promise<void> {
  const startTime = process.argv[2];
  const clock = startTime ? new TickingOffsetClock(startTime) : undefined;

  const node = await createNode({
    nodeId: "e2e",
    seed: true,
    ...(clock ? { clock } : {}),
    app: {
      dev: true,
      corsOrigin: "*",
      secureCookies: false,
    },
  });

  const coreServer = createServer((req, res) => {
    void handleNodeRequest(node, req, res);
  });
  const clinicianServer = createServer((req, res) => {
    if (req.url?.startsWith("/v1/")) {
      void handleNodeRequest(node, req, res);
      return;
    }
    serveStatic(CLINICIAN_DIST, req, res);
  });
  const patientServer = createServer((req, res) => {
    serveStatic(PATIENT_WEB_DIST, req, res);
  });

  const [corePort, clinicianPort, patientPort] = await Promise.all([
    listen(coreServer),
    listen(clinicianServer),
    listen(patientServer),
  ]);

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await node.close();
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown());
  process.stdin.resume();
  process.stdin.on("end", () => void shutdown());

  process.stdout.write(
    `${JSON.stringify({
      coreUrl: `http://127.0.0.1:${corePort}`,
      clinicianUrl: `http://127.0.0.1:${clinicianPort}`,
      patientUrl: `http://127.0.0.1:${patientPort}`,
    })}\n`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
