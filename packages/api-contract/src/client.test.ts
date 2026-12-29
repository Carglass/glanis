import { expect, it, vi } from "vite-plus/test";
import { createClient } from "./client";

const endpointSpy = vi.hoisted(() => ({ count: 0 }));

vi.mock("effect/http-api/HttpApiClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("effect/http-api/HttpApiClient")>();
  return {
    ...actual,
    endpoint: (...args: Parameters<typeof actual.endpoint>) => {
      endpointSpy.count += 1;
      return actual.endpoint(...args);
    },
  };
});

it.each(["include", "omit"] as const)(
  "applies credentials=%s and refuses redirects on the executing fetch",
  async (credentials) => {
    let observed: RequestInit | undefined;
    const api = createClient({
      baseUrl: "https://node.test",
      credentials,
      fetch: async (_url, init) => {
        observed = init;
        return Response.json({ ok: true });
      },
    });
    expect(await api.public.health()).toEqual({ ok: true });
    expect(observed).toMatchObject({ credentials, redirect: "error" });
  },
);

it("compiles each API endpoint lazily on first call and caches it", async () => {
  endpointSpy.count = 0;
  const api = createClient({
    baseUrl: "https://node.test",
    fetch: async () => Response.json({ ok: true }),
  });
  expect(endpointSpy.count).toBe(0);
  expect(await api.public.health()).toEqual({ ok: true });
  expect(endpointSpy.count).toBe(1);
  expect(await api.public.health()).toEqual({ ok: true });
  expect(endpointSpy.count).toBe(1);
});
