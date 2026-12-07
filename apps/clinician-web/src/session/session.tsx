import type { Clinician, ClinicianSession, SessionMethod } from "@glanis/api-contract";
import type { ClinicianId, Subject } from "@glanis/domain";
import { QueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { call, classify, isTransient, nodeBaseUrl, onUnauthenticated, probe } from "../api/runtime";
import { DraftAutosaver, type DraftFields } from "../drafts/autosaver";
import { WorkspaceStore } from "../workspace/store";

export type LockReason = "idle" | "manual" | "expired";

export const SIGNIN_ERRORS = [
  "missing_state",
  "invalid_state",
  "provider_error",
  "invalid_token",
  "unknown_account",
  "provider_unavailable",
] as const;
export type SignInError = (typeof SIGNIN_ERRORS)[number] | "unreachable";

export type SessionState =
  | { readonly status: "loading" }
  | { readonly status: "signed-out"; readonly error: SignInError | null }
  | { readonly status: "signed-in"; readonly session: ClinicianSession; readonly queries: QueryClient }
  | {
      readonly status: "locked";
      readonly clinician: Clinician;
      readonly method: SessionMethod;
      readonly reason: LockReason;
    };

export interface SessionApi {
  readonly state: SessionState;
  readonly workspace: WorkspaceStore;
  readonly refresh: () => Promise<void>;
  readonly devSignIn: (clinicianId: ClinicianId) => Promise<void>;
  /** Navigates to the node's OIDC start (a full page load: the provider redirects back). */
  readonly oidcSignIn: (reauth: boolean) => void;
  readonly lock: (reason: LockReason) => void;
  readonly signOut: () => Promise<void>;
}

const SessionContext = createContext<SessionApi | null>(null);

/**
 * `networkMode: "always"`: the app classifies failures itself (offline drafts, sign-off needing the
 * server), so a request is never silently paused because the browser reported `offline`.
 */
const newQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { staleTime: 5_000, retry: false, networkMode: "always" },
      mutations: { gcTime: 0, networkMode: "always" },
    },
  });

const saveDraft = (subject: Subject) => (draftId: string | null, fields: DraftFields) => {
  const payload = {
    category: fields.category,
    labels: fields.labels,
    content: { title: fields.title.trim(), ...(fields.text ? { text: fields.text } : {}) },
  };
  return call((api) =>
    draftId === null
      ? api.clinician.createDraft({ params: { subject }, payload })
      : api.clinician.updateDraft({ params: { draftId }, payload }),
  );
};

/** Reads (and removes from the address bar) the enumerated `signin_error` the node's OIDC callback redirects with. */
function takeSignInError(): SignInError | null {
  const url = new URL(window.location.href);
  const code = url.searchParams.get("signin_error");
  if (code === null) return null;
  url.searchParams.delete("signin_error");
  window.history.replaceState(window.history.state, "", url);
  return (SIGNIN_ERRORS as readonly string[]).includes(code) ? (code as SignInError) : "provider_error";
}

/**
 * The browser session (ADR-0008 §5). The node holds it; the app only learns who is signed in from
 * `GET /v1/auth/session`. Locking and signing out unmount every PHI view, drop the query cache and
 * opened content, and revoke the server session, so unlocking always means authenticating again.
 */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ status: "loading" });
  const stateRef = useRef(state);
  stateRef.current = state;
  const workspace = useMemo(
    () =>
      new WorkspaceStore(
        (subject) =>
          new DraftAutosaver({
            save: saveDraft(subject),
            isTransient,
            describe: (e) => classify(e).message,
          }),
      ),
    [],
  );
  /** Ends the previous session before a new one starts, so a late logout never revokes the new cookie. */
  const ending = useRef<Promise<void>>(Promise.resolve());

  const enter = useCallback(
    (session: ClinicianSession) => {
      const previous = stateRef.current;
      workspace.bind(session.clinician.id);
      setState({ status: "signed-in", session, queries: newQueryClient() });
      // Unlocked by the same clinician: drafts kept through the lock are saved now.
      if (previous.status === "locked") workspace.retryAll();
    },
    [workspace],
  );

  const refresh = useCallback(async () => {
    try {
      enter(await probe((api) => api.clinician.session()));
    } catch (error) {
      const kind = classify(error).kind;
      setState({ status: "signed-out", error: kind === "offline" ? "unreachable" : null });
    }
  }, [enter]);

  useEffect(() => {
    const error = takeSignInError();
    if (error) setState({ status: "signed-out", error });
    else void refresh();
  }, [refresh]);

  const leave = useCallback(
    (next: SessionState, opts: { revoke: boolean; wipe: boolean }) => {
      const current = stateRef.current;
      // Unmount every PHI view first; saving and revoking happen behind the lock screen.
      if (current.status === "signed-in") current.queries.clear();
      workspace.opened.clear();
      setState(next);
      const previous = ending.current;
      ending.current = (async () => {
        await previous;
        if (opts.revoke) {
          await workspace.flushAll();
          await call((api) => api.auth.logout()).catch(() => undefined);
        }
        if (opts.wipe) workspace.wipe();
        else workspace.lock();
      })();
    },
    [workspace],
  );

  const lock = useCallback(
    (reason: LockReason) => {
      const current = stateRef.current;
      if (current.status !== "signed-in") return;
      leave(
        { status: "locked", clinician: current.session.clinician, method: current.session.method, reason },
        { revoke: reason !== "expired", wipe: false },
      );
    },
    [leave],
  );

  const signOut = useCallback(async () => {
    const current = stateRef.current;
    window.history.replaceState(null, "", "/");
    leave({ status: "signed-out", error: null }, { revoke: current.status === "signed-in", wipe: true });
    await ending.current;
  }, [leave]);

  const devSignIn = useCallback(
    async (clinicianId: ClinicianId) => {
      await ending.current;
      const current = stateRef.current;
      if (current.status === "locked" && current.clinician.id !== clinicianId) {
        workspace.wipe();
        window.history.replaceState(null, "", "/");
      }
      enter(await call((api) => api.auth.devLogin({ payload: { clinicianId } })));
    },
    [enter, workspace],
  );

  const oidcSignIn = useCallback((reauth: boolean) => {
    void ending.current.then(() => {
      window.location.assign(`${nodeBaseUrl.replace(/\/$/, "")}/v1/auth/oidc/start${reauth ? "?reauth=1" : ""}`);
    });
  }, []);

  // Any 401 while signed in means the server ended the session (idle, expiry, revoked elsewhere).
  useEffect(() => onUnauthenticated(() => lock("expired")), [lock]);

  const api = useMemo<SessionApi>(
    () => ({ state, workspace, refresh, devSignIn, oidcSignIn, lock, signOut }),
    [state, workspace, refresh, devSignIn, oidcSignIn, lock, signOut],
  );
  return <SessionContext.Provider value={api}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionApi {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession outside SessionProvider");
  return session;
}

/** The signed-in session; only for components rendered while signed in. */
export function useSignedIn(): Extract<SessionState, { status: "signed-in" }> & SessionApi {
  const session = useSession();
  if (session.state.status !== "signed-in") throw new Error("Not signed in");
  return { ...session, ...session.state };
}
