import { parseJson } from "@glanis/domain";
import type { z } from "zod";
import { type RouteDef, type RouteName, type Routes, routes } from "./routes";

type PathParams<P extends string> = P extends `${string}:${infer K}/${infer Rest}`
  ? { [k in K]: string } & PathParams<`/${Rest}`>
  : P extends `${string}:${infer K}`
    ? { [k in K]: string }
    : unknown;

type HasKeys<T> = keyof T extends never ? false : true;

export type RouteInput<R extends RouteDef> = (R extends { body: z.ZodType } ? { body: z.input<R["body"]> } : unknown) &
  (R extends { query: z.ZodType } ? { query?: z.input<R["query"]> } : unknown) &
  (HasKeys<PathParams<R["path"]>> extends true ? { params: PathParams<R["path"]> } : unknown);

export type RouteOutput<R extends RouteDef> = z.output<R["response"]>;

export interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ClientOptions {
  baseUrl: string;
  token?: string;
  fetch?: typeof fetch;
}

export function buildPath(path: string, params: Record<string, string> = {}): string {
  return path.replace(/:([A-Za-z]+)/g, (_, key: string) => {
    const value = params[key];
    if (value === undefined) throw new Error(`missing path parameter ${key}`);
    return encodeURIComponent(value);
  });
}

/** A typed client derived from the route table. Responses are validated against the contract. */
export function createClient(options: ClientOptions) {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const base = options.baseUrl.replace(/\/$/, "");

  async function call<K extends RouteName>(name: K, input?: RouteInput<Routes[K]>): Promise<RouteOutput<Routes[K]>> {
    const route: RouteDef = routes[name];
    const i = (input ?? {}) as { body?: unknown; query?: Record<string, unknown>; params?: Record<string, string> };
    let url = base + buildPath(route.path, i.params);
    if (i.query) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(i.query)) if (v !== undefined) qs.set(k, String(v));
      const s = qs.toString();
      if (s) url += `?${s}`;
    }
    const headers: Record<string, string> = { accept: "application/json" };
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (i.body !== undefined) headers["content-type"] = "application/json";
    const res = await doFetch(url, {
      method: route.method,
      headers,
      body: i.body === undefined ? undefined : JSON.stringify(i.body),
    });
    // Bytes, not res.text(): that would replace invalid UTF-8 before the strict parser saw it.
    const body = new Uint8Array(await res.arrayBuffer());
    // Strict I-JSON: responses carry signed objects, and duplicate member names
    // must be refused rather than resolved last-wins (ADR-0009 §4).
    let json: unknown = null;
    if (body.length > 0) {
      try {
        json = parseJson(body);
      } catch (error) {
        // Not the node speaking (a proxy's HTML page, a mangled body): report it as a bad gateway
        // whatever the status, so callers never mistake it for the node refusing their request.
        throw new ApiError(
          502,
          "invalid_response",
          `HTTP ${res.status} response is not I-JSON: ${(error as Error).message}`,
        );
      }
    }
    if (!res.ok) {
      const err = (json as ErrorBody | null)?.error;
      throw new ApiError(res.status, err?.code ?? "http_error", err?.message ?? res.statusText, err?.details);
    }
    return route.response.parse(json) as RouteOutput<Routes[K]>;
  }

  return { call };
}

export type Client = ReturnType<typeof createClient>;
