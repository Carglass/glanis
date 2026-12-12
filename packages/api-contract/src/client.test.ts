import { expect, it } from "vitest";
import { createClient } from "./client";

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
