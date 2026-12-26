import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createClient, SESSION_COOKIE } from "@glanis/api-contract";
import { ClinicianId, OrganizationId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeOidcClient } from "../auth/oidc";
import { OrgSignerMemoryLive } from "../crypto/org-signer-memory";
import { listAudit } from "../repos/audit";
import { createClinician } from "../repos/organizations";
import { revokeSession, setClinicianOidcIdentity } from "../repos/sessions";
import { createDraft } from "../services/clinical";
import { orgRead, orgTransaction, orgWrite, setOrgContext } from "../services/context";
import { authenticateSession, CurrentClinicianSession, DEFAULT_SESSION_POLICY } from "../services/sessions";
import { requireCurrentActor } from "../services/staff-authority";
import { startTestNode, type TestNode } from "./testing";
import { type MockIdp, startMockIdp } from "./testing-oidc";

const WEB = "https://clinic.example";

/** A test node's `fetch`, answering as the node behind `WEB` would. */
const call = (
  t: TestNode,
  path: string,
  init: RequestInit & { cookie?: string; origin?: string | null | undefined } = {},
) => {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("cookie", init.cookie);
  if (init.origin !== null) headers.set("origin", init.origin ?? WEB);
  if (init.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  return t.fetch(`${t.url}${path}`, { ...init, headers, redirect: "manual" });
};

/** The `Set-Cookie` header for `name`, parsed into its value and lowercased attributes. */
function setCookie(res: Response, name: string) {
  const raw = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  if (!raw) return;
  const [pair, ...attrs] = raw.split(";").map((s) => s.trim());
  const value = (pair ?? "").slice(name.length + 1);
  const attributes = new Map(
    attrs.map((a) => {
      const i = a.indexOf("=");
      return i === -1 ? [a.toLowerCase(), ""] : [a.slice(0, i).toLowerCase(), a.slice(i + 1)];
    }),
  );
  return { raw, value, attributes };
}

const tableRows = (t: TestNode, orgId: string, query: string) =>
  t.node.runEffect(
    orgRead(
      orgId,
      Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<Record<string, unknown>>(query).unprepared),
    ),
  );

/** PGlite has a single connection, so only PostgreSQL can hold a lock against a request. */
const pgDescribe = process.env.TEST_DATABASE_URL ? describe : describe.skip;

pgDescribe("staff check while it waits on the clinician row (PostgreSQL)", () => {
  let t: TestNode;
  beforeEach(async () => {
    t = await startTestNode(undefined, { app: { webOrigins: [WEB] } });
  });
  afterEach(() => t.close());

  const signIn = async () => {
    const login = await call(t, "/v1/auth/dev-login", {
      method: "POST",
      body: JSON.stringify({ clinicianId: "clin-brandt" }),
    });
    const token = setCookie(login, "glanis_session")?.value ?? "";
    const { info } = await t.node.runEffect(authenticateSession(token, DEFAULT_SESSION_POLICY));
    return { info, headers: { cookie: `glanis_session=${token}`, "x-glanis-session": info.sessionId } };
  };

  /** Sends a request, holds its staff check on the clinician row, and runs `meanwhile` before letting it go. */
  const requestDuring = async (
    headers: Record<string, string>,
    meanwhile: Effect.Effect<unknown, SqlError, SqlClient.SqlClient>,
  ) => {
    let pending: Promise<Response> | undefined;
    await t.node.runEffect(
      orgWrite(
        "org-northside",
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`SELECT 1 FROM clinicians WHERE id = 'clin-brandt' FOR UPDATE`;
          pending = call(t, "/v1/scheduling/check-in-code", { headers });
          const waiting = sql`SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
          for (let i = 0; (yield* waiting).length === 0; i++) {
            if (i === 500) return yield* Effect.die("the staff check never waited on the clinician row");
            yield* Effect.sleep(10);
          }
          yield* meanwhile;
        }),
      ),
    );
    const res = await pending;
    return { status: res?.status, body: await res?.json() };
  };

  const suspend = Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`UPDATE clinicians SET active = false WHERE id = 'clin-brandt'`,
  );
  const sessionEnded = { status: 403, body: { message: "Staff session ended. Sign in again." } };
  const authorizationChanged = { status: 403, body: { message: "Staff authorization changed. Sign in again." } };

  it("accepts a session that is still live after the wait", async () => {
    const { headers } = await signIn();
    expect(await requestDuring(headers, Effect.void)).toMatchObject({ status: 200 });
  });

  it("refuses a session revoked meanwhile", async () => {
    const { info, headers } = await signIn();
    const revoke = revokeSession(info.sessionId, t.clock.now().toISOString());
    expect(await requestDuring(headers, revoke)).toMatchObject(sessionEnded);
  });

  it("refuses a clinician suspended meanwhile", async () => {
    const { headers } = await signIn();
    expect(await requestDuring(headers, suspend)).toMatchObject(authorizationChanged);
  });

  it.each(["ttlMs", "idleMs"] as const)("refuses a session that passes its %s meanwhile", async (limit) => {
    const { info, headers } = await signIn();
    // For the absolute lifetime, activity up to the last moment keeps the session from going idle.
    const expire = Effect.gen(function* () {
      t.clock.advance(DEFAULT_SESSION_POLICY[limit]);
      if (limit === "idleMs") return;
      const seen = new Date(t.clock.now().getTime() - 1).toISOString();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE clinician_sessions SET last_seen_at = ${seen}::timestamptz WHERE id = ${info.sessionId}`;
    });
    expect(await requestDuring(headers, expire)).toMatchObject(sessionEnded);
  });

  it("checks only the clinician for a bearer caller", async () => {
    const { info } = await signIn();
    const headers = { authorization: "Bearer dev-brandt" };
    const revoke = revokeSession(info.sessionId, t.clock.now().toISOString());
    expect(await requestDuring(headers, revoke)).toMatchObject({ status: 200 });
    expect(await requestDuring(headers, suspend)).toMatchObject(authorizationChanged);
  });
});

describe("clinician BFF sessions (development sign-in)", () => {
  let t: TestNode;
  beforeEach(async () => {
    t = await startTestNode(undefined, { app: { webOrigins: [WEB], session: { idleMs: 10 * 60_000 } } });
  });
  afterEach(() => t.close());

  const devLogin = (clinicianId: string, origin?: string | null) =>
    call(t, "/v1/auth/dev-login", { method: "POST", body: JSON.stringify({ clinicianId }), origin });

  it("refuses a queued write after suspension and reactivation with the same role", async () => {
    const login = await devLogin("clin-desk");
    const token = setCookie(login, "glanis_session")?.value ?? "";
    const { principal, info } = await t.node.runEffect(authenticateSession(token, DEFAULT_SESSION_POLICY));
    const admin = t.clinician("dev-admin").practice;
    for (const active of [false, true]) {
      await admin.updateStaff({
        params: { id: principal.clinicianId },
        payload: { role: "receptionist", previousRole: "receptionist", active, previousActive: !active },
      });
    }
    await expect(
      t.node.runEffect(
        orgTransaction(principal.organizationId, requireCurrentActor(principal)).pipe(
          Effect.provideService(CurrentClinicianSession, info),
        ),
      ),
    ).rejects.toThrow(/Staff session ended/);
  });

  it("rejects a previously authenticated writer after logout even when the same staff member signs back in", async () => {
    const login = await devLogin("clin-okafor");
    const token = setCookie(login, "glanis_session")?.value ?? "";
    const { principal, info } = await t.node.runEffect(authenticateSession(token, DEFAULT_SESSION_POLICY));
    const check = () =>
      t.node.runEffect(
        orgTransaction(principal.organizationId, requireCurrentActor(principal)).pipe(
          Effect.provideService(CurrentClinicianSession, info),
        ),
      );
    await check();
    const logout = await call(t, "/v1/auth/logout", {
      method: "POST",
      cookie: `glanis_session=${token}`,
      headers: { "x-glanis-session": info.sessionId },
    });
    expect(logout.ok).toBe(true);
    expect((await devLogin("clin-okafor")).ok).toBe(true);
    await expect(check()).rejects.toThrow(/Staff session ended/);
    await expect(
      t.node.runEffect(
        createDraft(principal, "patient", {
          clientDraftId: crypto.randomUUID(),
          category: "allergies",
          labels: [],
          content: { title: "Latex" },
        }).pipe(Effect.provideService(CurrentClinicianSession, info)),
      ),
    ).rejects.toThrow(/Staff session ended/);
  });

  it.each(["ttlMs", "idleMs"] as const)("refuses a write once the session passes its %s", async (limit) => {
    const login = await devLogin("clin-okafor");
    const token = setCookie(login, "glanis_session")?.value ?? "";
    const { principal, info } = await t.node.runEffect(authenticateSession(token, DEFAULT_SESSION_POLICY));
    // An idle window longer than the lifetime isolates the absolute limit.
    const session = limit === "ttlMs" ? { ...info, idleMs: 2 * DEFAULT_SESSION_POLICY.ttlMs } : info;
    const check = () =>
      t.node.runEffect(
        orgTransaction(principal.organizationId, requireCurrentActor(principal)).pipe(
          Effect.provideService(CurrentClinicianSession, session),
        ),
      );
    t.clock.advance(DEFAULT_SESSION_POLICY[limit] - 1);
    await check();
    t.clock.advance(1);
    await expect(check()).rejects.toThrow(/Staff session ended/);
  });

  it("signs in with an HttpOnly SameSite=Strict cookie and never returns a token", async () => {
    const providers = await (await call(t, "/v1/auth/providers")).json();
    expect(providers).toEqual({ devLogin: true, oidc: false });
    const accounts = await t.client().public.devClinicians();
    expect(accounts.clinicians.map((c) => c.id).sort()).toEqual([
      "clin-admin",
      "clin-brandt",
      "clin-desk",
      "clin-harbor-admin",
      "clin-moreau",
      "clin-okafor",
    ]);
    expect(JSON.stringify(accounts)).not.toContain("dev-okafor");

    const res = await devLogin("clin-okafor");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      clinician: { id: "clin-okafor", organization: { id: "org-harbor" } },
      method: "dev",
      idleTimeoutSeconds: 600,
    });
    // A plain-HTTP development node: no Secure, so no __Host- prefix either.
    const cookie = setCookie(res, "glanis_session");
    expect(cookie).toBeDefined();
    expect(cookie?.attributes.get("httponly")).toBe("");
    expect(cookie?.attributes.get("samesite")).toBe("Strict");
    expect(cookie?.attributes.get("path")).toBe("/");
    expect(cookie?.attributes.has("secure")).toBe(false);
    expect(JSON.stringify(body)).not.toContain(cookie?.value);

    // Only the SHA-384 hash is stored.
    const rows = await tableRows(t, "org-harbor", "SELECT token_hash FROM clinician_sessions");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.token_hash).not.toBe(cookie?.value);
    expect(String(rows[0]?.token_hash)).toHaveLength(64);

    const session = await call(t, "/v1/auth/session", { cookie: `glanis_session=${cookie?.value}`, origin: null });
    expect(session.status).toBe(200);
    expect(await session.json()).toMatchObject({ clinician: { displayName: "Dr. Amara Okafor" }, method: "dev" });
    const patients = await call(t, "/v1/patients", { cookie: `glanis_session=${cookie?.value}`, origin: null });
    expect(patients.status).toBe(200);
    // No browser or intermediary cache keeps PHI or session state, success or error alike.
    expect(session.headers.get("cache-control")).toBe("no-store");
    expect(patients.headers.get("cache-control")).toBe("no-store");
    expect((await call(t, "/v1/patients", { origin: null })).headers.get("cache-control")).toBe("no-store");
    expect((await call(t, "/v1/no-such-route", { origin: null })).headers.get("cache-control")).toBe("no-store");
  });

  it("requires the matching session for audited reads even with no Fetch Metadata", async () => {
    const login = await devLogin("clin-okafor");
    const cookie = `glanis_session=${setCookie(login, "glanis_session")?.value}`;
    const { sessionId } = (await login.json()) as { sessionId: string };
    const { subject } = await t
      .clinician("dev-okafor")
      .clinician.registerPatient({ payload: { displayName: "Test", birthDate: "1980-01-01" } });
    const path = `/v1/patients/${subject}/chart`;
    const summary = `/v1/patients/${subject}/clinical-summary`;
    for (const url of [path, summary, "/v1/received/missing", "/v1/encounters/missing"]) {
      expect((await call(t, url, { cookie, origin: null })).status).toBe(403);
      expect((await call(t, url, { cookie, headers: { "x-glanis-session": "stale" } })).status).toBe(401);
    }
    const events = () => t.node.runEffect(orgRead("org-harbor", listAudit("org-harbor")));
    expect((await events()).some((e) => e.type === "chart-viewed")).toBe(false);
    expect((await call(t, path, { cookie, origin: null, headers: { "x-glanis-session": sessionId } })).status).toBe(
      200,
    );
    expect((await events()).filter((e) => e.type === "chart-viewed")).toHaveLength(1);
    const bound = { cookie, origin: null, headers: { "x-glanis-session": sessionId } };
    expect((await call(t, summary, bound)).status).toBe(200);
    expect((await call(t, "/v1/encounters/missing", bound)).status).toBe(404);
    expect((await events()).filter((e) => e.type === "chart-viewed")).toHaveLength(2);
  });

  it("audits session creation and concurrent revocation exactly once without credentials or patient data", async () => {
    const login = await devLogin("clin-okafor");
    const cookie = `glanis_session=${setCookie(login, "glanis_session")?.value}`;
    const logout = () => call(t, "/v1/auth/logout", { method: "POST", cookie });
    const results = await Promise.all([logout(), logout()]);
    expect(results.map((r) => r.status)).toEqual([204, 204]);
    const events = await t.node.runEffect(orgRead("org-harbor", listAudit("org-harbor")));
    const auth = events.filter((e) => e.type.startsWith("clinician-"));
    expect(auth.map((e) => e.type)).toEqual(["clinician-signed-in", "clinician-session-revoked"]);
    for (const e of auth) {
      expect(e.subject).toBeNull();
      expect(e.details).toEqual({ method: "dev" });
      expect(e.actor).toEqual({ kind: "clinician", id: "clin-okafor" });
    }
  });

  it("requires an exact trusted Origin on cookie-authenticated state changes (CSRF)", async () => {
    const token = setCookie(await devLogin("clin-okafor"), "glanis_session")?.value;
    const cookie = `glanis_session=${token}`;
    const register = (origin: string | null) =>
      call(t, "/v1/patients", {
        method: "POST",
        cookie,
        origin,
        body: JSON.stringify({ displayName: "Csrf Probe", birthDate: "1980-01-01" }),
      });
    for (const origin of [
      null,
      "https://evil.example",
      "https://clinic.example.evil",
      "http://clinic.example",
      "null",
    ]) {
      const res = await register(origin);
      expect(res.status, String(origin)).toBe(403);
      expect(await res.json()).toMatchObject({ _tag: "Forbidden" });
    }
    expect((await register(WEB)).status).toBe(200);
    // A bearer token is not an ambient credential: no Origin needed.
    const bearer = await call(t, "/v1/patients", {
      method: "POST",
      origin: null,
      headers: { authorization: "Bearer dev-okafor" },
      body: JSON.stringify({ displayName: "Bearer Caller", birthDate: "1980-01-01" }),
    });
    expect(bearer.status).toBe(200);

    // Reads are audited too: a request the browser marks as from another origin (a sibling origin on
    // the same site still sends the Strict cookie) needs the trusted Origin as well.
    const read = (site: string, origin: string | null) =>
      call(t, "/v1/patients", { cookie, origin, headers: { "sec-fetch-site": site } });
    expect((await read("same-site", null)).status).toBe(403);
    expect((await read("same-site", "https://records.clinic.example")).status).toBe(403);
    expect((await read("cross-site", null)).status).toBe(403);
    expect((await read("same-site", WEB)).status).toBe(200);
    expect((await read("same-origin", null)).status).toBe(200);
    expect((await read("none", null)).status).toBe(200);
    // The bearer client keeps working alongside cookie sessions.
    expect((await t.clinician("dev-okafor").clinician.listPatients()).patients).toHaveLength(2);
  });

  it("refuses development sign-in without a trusted Origin, for real accounts, and on production nodes", async () => {
    expect((await devLogin("clin-okafor", null)).status).toBe(403);
    expect((await devLogin("clin-okafor", "https://evil.example")).status).toBe(403);
    expect((await devLogin("clin-unknown")).status).toBe(404);
    // An account provisioned without a development token is never reachable by development sign-in.
    await t.node.runEffect(
      Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql.withTransaction(
          Effect.andThen(
            setOrgContext("org-harbor"),
            createClinician({
              id: ClinicianId.make("clin-real"),
              organizationId: OrganizationId.make("org-harbor"),
              displayName: "Real Account",
              role: "physician",
              tokenHash: "f".repeat(96),
            }),
          ),
        ),
      ),
    );
    expect((await devLogin("clin-real")).status).toBe(404);

    const prod = await startTestNode(undefined, {
      nodeId: "node-prod",
      seed: false,
      orgSignerLayer: OrgSignerMemoryLive({ allowInMemory: true }),
      app: { dev: false, corsOrigin: [], webOrigins: [WEB] },
    });
    try {
      const res = await prod.fetch(`${prod.url}/v1/auth/dev-login`, {
        method: "POST",
        headers: { origin: WEB, "content-type": "application/json" },
        body: JSON.stringify({ clinicianId: "clin-okafor" }),
      });
      expect(res.status).toBe(404);
      expect(await (await prod.fetch(`${prod.url}/v1/auth/providers`)).json()).toEqual({
        devLogin: false,
        oidc: false,
      });
    } finally {
      await prod.close();
    }
  });

  it("revokes the session on logout, and ends sessions after the idle timeout and absolute lifetime", async () => {
    const token = setCookie(await devLogin("clin-brandt"), "glanis_session")?.value;
    const cookie = `glanis_session=${token}`;
    expect((await call(t, "/v1/auth/logout", { method: "POST", cookie, origin: null })).status).toBe(403);
    const out = await call(t, "/v1/auth/logout", { method: "POST", cookie });
    expect(out.status).toBe(204);
    const cleared = setCookie(out, "glanis_session");
    expect(cleared?.value).toBe("");
    expect(cleared?.attributes.get("max-age")).toBe("0");
    expect((await call(t, "/v1/auth/session", { cookie })).status).toBe(401);
    const revoked = await tableRows(t, "org-northside", "SELECT revoked_at FROM clinician_sessions");
    expect(revoked[0]?.revoked_at).not.toBeNull();

    // Idle: 10 minutes without a request ends the session; activity keeps it alive.
    const idleLogin = await devLogin("clin-brandt");
    const idleId = ((await idleLogin.json()) as { sessionId: string }).sessionId;
    const idle = `glanis_session=${setCookie(idleLogin, "glanis_session")?.value}`;
    t.clock.advance(9 * 60_000);
    expect((await call(t, "/v1/auth/session", { cookie: idle })).status).toBe(200);
    t.clock.advance(9 * 60_000);
    expect((await call(t, "/v1/auth/session", { cookie: idle })).status).toBe(200);
    t.clock.advance(10 * 60_000 + 1);
    expect((await call(t, "/v1/auth/session", { cookie: idle })).status).toBe(401);
    // A logout after the idle timeout still marks the session revoked, so nothing can revive it.
    expect((await call(t, "/v1/auth/logout", { method: "POST", cookie: idle })).status).toBe(204);
    const idleRow = await tableRows(
      t,
      "org-northside",
      `SELECT revoked_at FROM clinician_sessions WHERE id = '${idleId}'`,
    );
    expect(idleRow[0]?.revoked_at).not.toBeNull();

    // Absolute: an active session still ends 12 hours after sign-in.
    const busy = `glanis_session=${setCookie(await devLogin("clin-brandt"), "glanis_session")?.value}`;
    let elapsedMinutes = 0;
    while (elapsedMinutes < 13 * 60) {
      t.clock.advance(9 * 60_000);
      elapsedMinutes += 9;
      const res = await call(t, "/v1/auth/session", { cookie: busy });
      if (res.status === 401) break;
    }
    expect(elapsedMinutes).toBeGreaterThanOrEqual(12 * 60);
    expect(elapsedMinutes).toBeLessThanOrEqual(12 * 60 + 9);
  });

  it("records activity often enough to keep a session open under a short idle timeout", async () => {
    const short = await startTestNode(undefined, { app: { webOrigins: [WEB], session: { idleMs: 90_000 } } });
    try {
      const login = await call(short, "/v1/auth/dev-login", {
        method: "POST",
        body: JSON.stringify({ clinicianId: "clin-okafor" }),
      });
      const cookie = `glanis_session=${setCookie(login, "glanis_session")?.value}`;
      // A request every 50 s, under the 90 s idle timeout (and the usual 60 s write throttle).
      for (let i = 0; i < 4; i++) {
        short.clock.advance(50_000);
        expect((await call(short, "/v1/auth/session", { cookie })).status).toBe(200);
      }
    } finally {
      await short.close();
    }
  });

  it("binds requests and logout to the session the page holds (x-glanis-session)", async () => {
    const signIn = async (id: string) => {
      const res = await devLogin(id);
      const body = (await res.json()) as { sessionId: string | null };
      return { token: setCookie(res, "glanis_session")?.value, sessionId: body.sessionId ?? "" };
    };
    const first = await signIn("clin-okafor");
    // Another tab signs in: the browser's cookie now names a second session.
    const second = await signIn("clin-brandt");
    expect(first.sessionId).not.toBe(second.sessionId);
    const cookie = `glanis_session=${second.token}`;
    const as = (bound: string) => ({ cookie, origin: null, headers: { "x-glanis-session": bound } });
    expect((await call(t, "/v1/patients", as(first.sessionId))).status).toBe(401);
    expect((await call(t, "/v1/patients", as(second.sessionId))).status).toBe(200);
    // The first page's deferred logout leaves the new session and its cookie alone.
    const stale = await call(t, "/v1/auth/logout", { ...as(first.sessionId), method: "POST", origin: WEB });
    expect(stale.status).toBe(204);
    expect(setCookie(stale, "glanis_session")).toBeUndefined();
    expect((await call(t, "/v1/auth/session", { cookie, origin: null })).status).toBe(200);
    const own = await call(t, "/v1/auth/logout", { ...as(second.sessionId), method: "POST", origin: WEB });
    expect(own.status).toBe(204);
    // Even its own bound logout leaves the cookie name alone (a late deletion could wipe a newer one).
    expect(setCookie(own, "glanis_session")).toBeUndefined();
    expect((await call(t, "/v1/auth/session", { cookie, origin: null })).status).toBe(401);
    // A bearer caller has no session id.
    const bearer = await call(t, "/v1/auth/session", { origin: null, headers: { authorization: "Bearer dev-okafor" } });
    expect(await bearer.json()).toMatchObject({ method: "bearer", sessionId: null });
  });

  it("replaces the browser's previous session on a new sign-in", async () => {
    const first = `glanis_session=${setCookie(await devLogin("clin-okafor"), "glanis_session")?.value}`;
    const second = await call(t, "/v1/auth/dev-login", {
      method: "POST",
      cookie: first,
      body: JSON.stringify({ clinicianId: "clin-brandt" }),
    });
    expect(second.status).toBe(200);
    expect((await call(t, "/v1/auth/session", { cookie: first })).status).toBe(401);
  });

  it("confines development requests to loopback hosts, including via the Vite proxy", async () => {
    const accounts = (host: string) => call(t, "/v1/dev/clinicians", { headers: { host }, origin: null });
    for (const host of ["localhost:5173", "127.0.0.1:4000", "[::1]:8080"]) {
      expect((await accounts(host)).status, host).toBe(200);
    }
    for (const host of ["example.org", "localhost.example:5173", "127.0.0.1.example", "192.168.0.1:4000"]) {
      expect((await accounts(host)).status, host).toBe(403);
    }
  });

  it("gives credentialed CORS only to trusted web origins, never with a wildcard", async () => {
    const preflight = (origin: string) =>
      t.fetch(`${t.url}/v1/patients`, {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
      });
    const trusted = await preflight(WEB);
    expect(trusted.status).toBe(204);
    expect(trusted.headers.get("access-control-allow-origin")).toBe(WEB);
    expect(trusted.headers.get("access-control-allow-credentials")).toBe("true");
    // The local Expo web app can make bearer calls without credentials.
    const local = await preflight("http://localhost:8081");
    expect(local.headers.get("access-control-allow-origin")).toBe("http://localhost:8081");
    expect(local.headers.get("access-control-allow-credentials")).toBeNull();
    for (const origin of ["https://elsewhere.example", "https://localhost.example", "null", "file://localhost"]) {
      expect((await preflight(origin)).headers.get("access-control-allow-origin"), origin).toBeNull();
    }
    const simple = await t.fetch(`${t.url}/v1/health`, { headers: { origin: WEB } });
    expect(simple.headers.get("access-control-allow-credentials")).toBe("true");
    expect(simple.headers.get("access-control-allow-origin")).toBe(WEB);
  });

  it("uses a Secure __Host- cookie outside plain-HTTP development", async () => {
    const secure = await startTestNode(undefined, { app: { webOrigins: [WEB], secureCookies: true } });
    try {
      const res = await call(secure, "/v1/auth/dev-login", {
        method: "POST",
        body: JSON.stringify({ clinicianId: "clin-okafor" }),
      });
      const cookie = setCookie(res, SESSION_COOKIE);
      expect(cookie?.attributes.has("secure")).toBe(true);
      expect(cookie?.attributes.get("samesite")).toBe("Strict");
      expect(cookie?.attributes.get("path")).toBe("/");
      expect(setCookie(res, "glanis_session")).toBeUndefined();
      // The unprefixed development cookie means nothing to such a node.
      const plain = await call(secure, "/v1/auth/session", { cookie: `glanis_session=${cookie?.value}` });
      expect(plain.status).toBe(401);
      const ok = await call(secure, "/v1/auth/session", { cookie: `${SESSION_COOKIE}=${cookie?.value}` });
      expect(ok.status).toBe(200);
      // The generated client names the cookie scheme, so non-browser callers can use it as well.
      const viaClient = createClient({
        baseUrl: secure.url,
        fetch: (input, init) => {
          const req = new Request(input, init);
          req.headers.set("cookie", `${SESSION_COOKIE}=${cookie?.value}`);
          return secure.fetch(req);
        },
      });
      expect((await viaClient.clinician.session()).method).toBe("dev");
    } finally {
      await secure.close();
    }
  });
});

describe("clinician BFF sessions (OIDC authorization code + PKCE)", () => {
  const CLIENT_ID = "glanis-web";
  const CLIENT_SECRET = "s3cret with spaces";
  let t: TestNode;
  let idp: MockIdp;
  const REDIRECT = `${WEB}/v1/auth/oidc/callback`;

  beforeEach(async () => {
    const clock = { now: () => t.clock.now() };
    idp = await startMockIdp({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, now: () => clock.now() });
    t = await startTestNode(undefined, {
      app: {
        webOrigins: [WEB],
        secureCookies: true,
        oidc: {
          issuer: idp.issuer,
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
          redirectUri: REDIRECT,
          postLoginRedirect: "/",
          allowInsecureHttp: true,
        },
      },
    });
    await t.node.runEffect(
      Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql.withTransaction(
          Effect.andThen(
            setOrgContext("org-northside"),
            setClinicianOidcIdentity("clin-brandt", idp.issuer, "idp-brandt"),
          ),
        ),
      ),
    );
    idp.signInAs("idp-brandt");
  });
  afterEach(async () => {
    await t.close();
    await idp.close();
  });

  /** `/v1/auth/oidc/start`: the provider URL and the login-state cookie. */
  async function start(sessionCookie?: string) {
    const res = await call(t, "/v1/auth/oidc/start", {
      origin: null,
      ...(sessionCookie ? { cookie: `${SESSION_COOKIE}=${sessionCookie}` } : {}),
    });
    expect(res.status).toBe(302);
    const cookie = setCookie(res, "__Host-glanis_oidc_login");
    expect(cookie).toBeDefined();
    return { location: new URL(res.headers.get("location") ?? ""), cookie: cookie as NonNullable<typeof cookie> };
  }

  /** The browser at the provider, which approves and redirects back to the callback. */
  async function authorize(location: URL) {
    const res = await fetch(location, { redirect: "manual" });
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get("location") ?? "");
    expect(back.origin + back.pathname).toBe(REDIRECT);
    return back;
  }

  const callback = (back: URL, cookie?: string) =>
    call(t, `/v1/auth/oidc/callback${back.search}`, {
      origin: null,
      ...(cookie ? { cookie: `__Host-glanis_oidc_login=${cookie}` } : {}),
    });

  const expectFailure = (res: Response, code: string) => {
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/?signin_error=${code}`);
    expect(setCookie(res, SESSION_COOKIE)).toBeUndefined();
  };

  it("signs in through the provider with state, nonce and PKCE, and deletes the login state on use", async () => {
    expect(await (await call(t, "/v1/auth/providers")).json()).toEqual({ devLogin: true, oidc: true });
    const { location, cookie } = await start();
    expect(location.origin).toBe(idp.issuer);
    const p = location.searchParams;
    expect(p.get("response_type")).toBe("code");
    expect(p.get("client_id")).toBe(CLIENT_ID);
    expect(p.get("redirect_uri")).toBe(REDIRECT);
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("state")?.length).toBeGreaterThanOrEqual(43);
    expect(p.get("nonce")?.length).toBeGreaterThanOrEqual(43);
    // The login-state cookie: __Host- (Secure, Path=/), HttpOnly, SameSite=Lax, short-lived, and an
    // opaque reference: neither the state, the nonce nor the verifier travels in it.
    expect(cookie.attributes.get("httponly")).toBe("");
    expect(cookie.attributes.has("secure")).toBe(true);
    expect(cookie.attributes.get("samesite")).toBe("Lax");
    expect(cookie.attributes.get("path")).toBe("/");
    expect(Number(cookie.attributes.get("max-age"))).toBeLessThanOrEqual(600);
    expect(cookie.value).not.toBe(p.get("state"));
    expect(cookie.value).not.toBe(p.get("nonce"));

    const back = await authorize(location);
    const res = await callback(back, cookie.value);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    expect(res.headers.get("cache-control")).toBe("no-store");
    // The token request carried the PKCE verifier, which the provider checked against the challenge.
    expect(idp.tokenRequests.at(-1)?.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Login state deleted on use, the session cookie set, and no provider token anywhere in the response.
    const deleted = setCookie(res, "__Host-glanis_oidc_login");
    expect(deleted?.value).toBe("");
    expect(deleted?.attributes.get("max-age")).toBe("0");
    expect(deleted?.attributes.get("path")).toBe("/");
    const session = setCookie(res, SESSION_COOKIE);
    expect(session?.attributes.has("secure")).toBe(true);
    expect(session?.attributes.get("httponly")).toBe("");
    expect(session?.attributes.get("samesite")).toBe("Strict");
    expect(res.headers.getSetCookie().join(";")).not.toContain("provider-");
    const me = await call(t, "/v1/auth/session", { cookie: `${SESSION_COOKIE}=${session?.value}` });
    expect(await me.json()).toMatchObject({ clinician: { id: "clin-brandt" }, method: "oidc" });

    // A replayed callback (same cookie, same code and state) finds no login state.
    expectFailure(await callback(back, cookie.value), "invalid_state");
  });

  it("rejects a callback with a wrong state, without the login-state cookie, or with another flow's code", async () => {
    const a = await start();
    const backA = await authorize(a.location);
    const forged = new URL(backA);
    forged.searchParams.set("state", "attacker-state");
    expectFailure(await callback(forged, a.cookie.value), "invalid_state");
    // The failed attempt consumed the login state: the genuine callback cannot follow it.
    expectFailure(await callback(backA, a.cookie.value), "invalid_state");

    const b = await start();
    expectFailure(await callback(await authorize(b.location)), "missing_state");

    // Login CSRF / code injection: flow C's state with flow D's code. The provider's PKCE check fails,
    // because C's verifier does not match the challenge D's code was issued for.
    const c = await start();
    const d = await start();
    const backC = await authorize(c.location);
    const backD = await authorize(d.location);
    const mixed = new URL(backC);
    mixed.searchParams.set("code", backD.searchParams.get("code") ?? "");
    expectFailure(await callback(mixed, c.cookie.value), "invalid_token");

    const e = await start();
    const denied = new URL(REDIRECT);
    denied.searchParams.set("error", "access_denied");
    denied.searchParams.set("state", e.location.searchParams.get("state") ?? "");
    expectFailure(await callback(denied, e.cookie.value), "provider_error");
  });

  it("rejects ID tokens with a wrong nonce, audience, issuer, age or signing key", async () => {
    for (const tampering of [
      { nonce: "replayed-nonce" },
      { audience: "another-client" },
      { audience: [CLIENT_ID, "another-client"] },
      { issuer: "https://evil.example" },
      { ageSeconds: 3600 },
      { foreignKey: true },
    ]) {
      const { location, cookie } = await start();
      idp.tamperNextToken(tampering);
      expectFailure(await callback(await authorize(location), cookie.value), "invalid_token");
    }
  });

  it("refuses an identity mapped to no clinician, and expired login states", async () => {
    idp.signInAs("idp-stranger");
    const a = await start();
    expectFailure(await callback(await authorize(a.location), a.cookie.value), "unknown_account");

    idp.signInAs("idp-brandt");
    const b = await start();
    const back = await authorize(b.location);
    t.clock.advance(11 * 60_000);
    expectFailure(await callback(back, b.cookie.value), "invalid_state");
  });

  it("has the provider authenticate afresh on every sign-in, and checks that it did", async () => {
    const { location, cookie } = await start();
    expect(location.searchParams.get("prompt")).toBe("login");
    expect(location.searchParams.get("max_age")).toBe("0");
    const res = await callback(await authorize(location), cookie.value);
    expect(res.headers.get("location")).toBe("/");
    expect(setCookie(res, SESSION_COOKIE)).toBeDefined();

    // A provider that ignored prompt=login and reused its session, even one only 30 seconds old, or
    // that says nothing of when the user authenticated, signs no one in (nor unlocks a workspace).
    for (const mode of [{ reuseSessionAgeSeconds: 30 }, { reuseSessionAgeSeconds: 15 * 60 }, { omitAuthTime: true }]) {
      const again = await start();
      idp.authenticateNext(mode);
      expectFailure(await callback(await authorize(again.location), again.cookie.value), "invalid_token");
    }
  });

  it("ends the browser's previous session, whose cookie the cross-site callback does not carry", async () => {
    const first = await start();
    const firstSession = setCookie(await callback(await authorize(first.location), first.cookie.value), SESSION_COOKIE);
    const old = `${SESSION_COOKIE}=${firstSession?.value}`;
    expect((await call(t, "/v1/auth/session", { cookie: old, origin: null })).status).toBe(200);

    // The start (a same-origin navigation) carries the session cookie; the callback does not.
    const second = await start(firstSession?.value);
    const res = await callback(await authorize(second.location), second.cookie.value);
    expect(res.headers.get("location")).toBe("/");
    const fresh = setCookie(res, SESSION_COOKIE);
    expect((await call(t, "/v1/auth/session", { cookie: old, origin: null })).status).toBe(401);
    const current = await call(t, "/v1/auth/session", { cookie: `${SESSION_COOKIE}=${fresh?.value}`, origin: null });
    expect(current.status).toBe(200);
  });
});

describe("OIDC provider requests", () => {
  it("refuses to follow a redirect from the provider", async () => {
    // The discovery document is only reachable through a redirect.
    const server = createServer((req, res) => {
      if (req.url === "/.well-known/openid-configuration") {
        res.writeHead(302, { location: "/moved" }).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const client = makeOidcClient({
        issuer,
        clientId: "glanis-web",
        clientSecret: "secret",
        redirectUri: `${WEB}/v1/auth/oidc/callback`,
        allowInsecureHttp: true,
      });
      const result = await Effect.runPromise(
        Effect.result(client.authorizationUrl({ state: "s", nonce: "n", codeVerifier: "v".repeat(43) })),
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") expect(result.failure).toMatchObject({ reason: "discovery" });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("aborts an oversized provider response while streaming, without buffering the rest", async () => {
    let chunksPulled = 0;
    let canceled = false;
    const chunk = new Uint8Array(64 * 1024).fill(0x20); // 64 KiB each; limit is 256 KiB
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        // Would stream 1 MiB if buffered to completion.
        if (chunksPulled <= 16) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() {
        canceled = true;
      },
    });
    const client = makeOidcClient({
      issuer: "https://idp.example",
      clientId: "glanis-web",
      clientSecret: "secret",
      redirectUri: `${WEB}/v1/auth/oidc/callback`,
      fetch: async () => new Response(stream, { status: 200, headers: { "content-type": "application/json" } }),
    });
    const result = await Effect.runPromise(
      Effect.result(client.authorizationUrl({ state: "s", nonce: "n", codeVerifier: "v".repeat(43) })),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure).toMatchObject({ reason: "discovery", message: "Provider response is too large" });
    }
    expect(canceled).toBe(true);
    // 4 chunks = 256 KiB, 5th chunk crosses the limit and cancels before the remaining chunks are read.
    expect(chunksPulled).toBeLessThanOrEqual(6);
  });
});
