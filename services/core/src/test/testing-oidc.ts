import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Jwk from "effect/jose/Jwk";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { pkceChallenge } from "../auth/oidc";

const cryptoLayer = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));
const run = <A, E>(effect: Effect.Effect<A, E, Signature.Signature>) =>
  Effect.runPromise(Effect.provide(effect, cryptoLayer));

const Claims = Schema.Struct({
  iss: Schema.String,
  sub: Schema.String,
  aud: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
  nonce: Schema.String,
  iat: Schema.Number,
  exp: Schema.Number,
  azp: Schema.optionalKey(Schema.String),
  auth_time: Schema.optionalKey(Schema.Number),
});

interface PendingCode {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly nonce: string;
  readonly subject: string;
  /** When the user authenticated (seconds): now, unless the provider reused an earlier session. */
  readonly authTime: number;
}

/** How the next ID token the provider issues deviates from a correct one (negative tests). */
export interface TokenTampering {
  nonce?: string;
  audience?: string | string[];
  issuer?: string;
  /** Issued this many seconds before the provider's clock. */
  ageSeconds?: number;
  /** Signed with a key the JWKS does not publish. */
  foreignKey?: boolean;
}

/** How the next authorization authenticates the user (re-authentication tests). */
export interface AuthenticationMode {
  /** Reuses a provider session this many seconds old instead of authenticating again. */
  reuseSessionAgeSeconds?: number;
  /** Omits `auth_time` from the ID token. */
  omitAuthTime?: boolean;
}

/**
 * An in-process OpenID Connect provider on a loopback port: discovery, an authorization endpoint
 * that approves at once, a token endpoint that checks client authentication, the redirect URI and
 * the PKCE `S256` verifier, and a JWKS endpoint. ID tokens are ES256 and use the caller's clock.
 */
export async function startMockIdp(options: {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly now: () => Date;
}) {
  const kid = "mock-1";
  const pair = await run(Jwk.generateKeyPair({ algorithm: "ES256", kid }));
  const signingKey = await run(Jwk.importPrivate(pair.privateKey, "ES256"));
  const foreign = await run(Jwk.generateKeyPair({ algorithm: "ES256", kid }));
  const foreignKey = await run(Jwk.importPrivate(foreign.privateKey, "ES256"));
  const codes = new Map<string, PendingCode>();
  const tokenRequests: URLSearchParams[] = [];
  const omitAuthTimeCodes = new Set<string>();
  let subject = "idp-user-1";
  let tampering: TokenTampering = {};
  let authentication: AuthenticationMode = {};
  let issuer = "";

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", issuer);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/.well-known/openid-configuration") {
      return json(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        id_token_signing_alg_values_supported: ["ES256"],
      });
    }
    if (url.pathname === "/jwks") return json(200, { keys: [pair.publicKey] });
    if (url.pathname === "/authorize") {
      const p = url.searchParams;
      if (p.get("response_type") !== "code" || p.get("code_challenge_method") !== "S256" || !p.get("code_challenge")) {
        return json(400, { error: "invalid_request" });
      }
      const code = `code-${codes.size + 1}-${Math.random().toString(36).slice(2)}`;
      codes.set(code, {
        clientId: p.get("client_id") ?? "",
        redirectUri: p.get("redirect_uri") ?? "",
        codeChallenge: p.get("code_challenge") ?? "",
        nonce: p.get("nonce") ?? "",
        subject,
        authTime: Math.floor(options.now().getTime() / 1000) - (authentication.reuseSessionAgeSeconds ?? 0),
      });
      const omitAuthTime = authentication.omitAuthTime === true;
      authentication = {};
      if (omitAuthTime) omitAuthTimeCodes.add(code);
      const back = new URL(p.get("redirect_uri") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", p.get("state") ?? "");
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const p = new URLSearchParams(body);
      tokenRequests.push(p);
      // client_secret_basic: Base64 of the form-encoded id and secret (RFC 6749 §2.3.1).
      const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const [id, secret] = Buffer.from(basic, "base64")
        .toString()
        .split(":")
        .map((s) => decodeURIComponent(s.replace(/\+/g, " ")));
      if (id !== options.clientId || secret !== options.clientSecret) return json(401, { error: "invalid_client" });
      const code = p.get("code") ?? "";
      const pending = codes.get(code);
      codes.delete(code);
      if (
        !pending ||
        p.get("grant_type") !== "authorization_code" ||
        pending.clientId !== options.clientId ||
        pending.redirectUri !== p.get("redirect_uri") ||
        pkceChallenge(p.get("code_verifier") ?? "") !== pending.codeChallenge
      ) {
        return json(400, { error: "invalid_grant" });
      }
      const now = Math.floor(options.now().getTime() / 1000) - (tampering.ageSeconds ?? 0);
      const claims = {
        iss: tampering.issuer ?? issuer,
        sub: pending.subject,
        aud: tampering.audience ?? options.clientId,
        nonce: tampering.nonce ?? pending.nonce,
        iat: now,
        exp: now + 300,
        ...(omitAuthTimeCodes.delete(code) ? {} : { auth_time: pending.authTime }),
      };
      const token = await run(
        Jwt.sign(Claims, claims, tampering.foreignKey ? foreignKey : signingKey, { kid, typ: "JWT" }),
      );
      tampering = {};
      return json(200, {
        access_token: "provider-access-token",
        refresh_token: "provider-refresh-token",
        token_type: "Bearer",
        expires_in: 300,
        id_token: Redacted.value(token),
      });
    }
    json(404, { error: "not_found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    issuer,
    tokenRequests,
    /** The subject the next authorization approves. */
    signInAs(s: string) {
      subject = s;
    },
    tamperNextToken(t: TokenTampering) {
      tampering = t;
    },
    /** How the next authorization authenticates the user. */
    authenticateNext(mode: AuthenticationMode) {
      authentication = mode;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export type MockIdp = Awaited<ReturnType<typeof startMockIdp>>;
