import type { OidcOptions } from "../auth/oidc";
import { DEFAULT_SESSION_POLICY, type SessionPolicy } from "../services/sessions";
import type { BrowserPolicy } from "./auth";

export interface AppOptions {
  /** Exposes development endpoints (the seeded account list and development sign-in). */
  readonly dev: boolean;
  /** Origins allowed plain (credential-less) CORS, for bearer callers. In development, `"*"` only allows loopback origins. */
  readonly corsOrigin: string | string[];
  /**
   * Browser origins the clinician web app is served from. They get credentialed CORS,
   * and a cookie-authenticated request that changes state must carry one of them as its `Origin`.
   */
  readonly webOrigins?: readonly string[];
  /**
   * Whether cookies are `Secure` (and use the `__Host-` / `__Secure-` names). Only a development
   * node served over plain HTTP may turn it off.
   */
  readonly secureCookies?: boolean;
  /** Session lifetimes, overriding `DEFAULT_SESSION_POLICY`. */
  readonly session?: Partial<SessionPolicy>;
  /** OpenID Connect sign-in; without it only development sign-in (and bearer tokens) remain. */
  readonly oidc?: OidcOptions;
}

export const browserPolicy = (options: AppOptions): BrowserPolicy => ({
  secure: options.secureCookies ?? !options.dev,
  webOrigins: options.webOrigins ?? [],
  dev: options.dev,
});

export const sessionPolicy = (options: AppOptions): SessionPolicy => ({
  ...DEFAULT_SESSION_POLICY,
  ...options.session,
});
