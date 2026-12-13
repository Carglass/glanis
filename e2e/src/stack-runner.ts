import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { createNode, type GlanisNode } from "../../services/core/src/node";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const CLINICIAN_DIST = resolve(REPO_ROOT, "apps/clinician-web/dist");
const PATIENT_WEB_DIST = resolve(REPO_ROOT, "e2e/.dist-patient-web");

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

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", rejectBody);
  });
}

async function handleNodeRequest(node: GlanisNode, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const host = req.headers.host ?? "127.0.0.1";
    const url = `http://${host}${req.url ?? "/"}`;
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        headers.set(key, value.join(key.toLowerCase() === "cookie" ? "; " : ", "));
      } else {
        headers.set(key, value);
      }
    }
    const method = req.method ?? "GET";
    const init: RequestInit = { method, headers };
    if (method !== "GET" && method !== "HEAD") {
      const body = await readBody(req);
      if (body.length > 0) {
        init.body = new Uint8Array(body);
      }
    }
    const response = await node.fetch(new Request(url, init));
    res.statusCode = response.status;
    const setCookies = response.headers.getSetCookie();
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() === "set-cookie") return;
      res.setHeader(key, value);
    });
    if (setCookies.length > 0) {
      res.setHeader("set-cookie", setCookies);
    }
    const payload = Buffer.from(await response.arrayBuffer());
    res.end(payload);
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

function listen(server: Server): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr) {
        rejectPort(new Error("Server failed to bind ephemeral port"));
        return;
      }
      resolvePort(addr.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose) => {
    server.close(() => resolveClose());
  });
}

function parseArg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const nodeId = parseArg("--node-id") ?? `e2e-${process.pid}`;
  const startTime = parseArg("--time");
  const clock = startTime ? new TickingOffsetClock(startTime) : undefined;

  const node = await createNode({
    nodeId,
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
    const reqUrl = req.url ?? "/";
    if (reqUrl === "/v1" || reqUrl.startsWith("/v1/") || reqUrl.startsWith("/v1?")) {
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
    await Promise.all([closeServer(patientServer), closeServer(clinicianServer), closeServer(coreServer)]);
    await node.close();
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  process.stdin.resume();
  process.stdin.on("end", () => void shutdown());
  process.stdin.on("close", () => void shutdown());

  process.stdout.write(
    `${JSON.stringify({
      nodeId,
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
