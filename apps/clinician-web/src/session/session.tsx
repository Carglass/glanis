import type { Clinician, ClinicianSession, SessionMethod } from "@glanis/api-contract";
import { createClient } from "@glanis/api-contract";
import type { ClinicianId, Subject } from "@glanis/domain";
import { QueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  bindSession,
  call,
  classify,
  isTransient,
  logoutSession,
  nodeBaseUrl,
  onUnauthenticated,
  probe,
} from "../api/runtime";
import { type AutosaverOptions, DraftAutosaver } from "../drafts/autosaver";
import { createEncounterDocs } from "../encounters/client";
import { WorkspaceStore } from "../workspace/store";
import { openSessionChannel, pendingLogout, type SessionEvent } from "./coordination";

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
  /**
   * Navigates to the node's OIDC start (a full page load: the provider authenticates the user
   * afresh and redirects back). Rejects, without leaving, while a previous session cannot be
   * revoked (the node is unreachable).
   */
  readonly oidcSignIn: () => Promise<void>;
  readonly resumeOidc: () => Promise<void>;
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

const saveDraft =
  (subject: Subject): AutosaverOptions["save"] =>
  (target, fields) => {
    const payload = {
      category: fields.category,
      labels: fields.labels,
      content: { ...fields.structured, title: fields.title.trim(), ...(fields.text ? { text: fields.text } : {}) },
    };
    return call((api) =>
      "clientDraftId" in target
        ? api.clinician.createDraft({
            params: { subject },
            payload: { ...payload, clientDraftId: target.clientDraftId },
          })
        : api.clinician.updateDraft({
            params: { draftId: target.id },
            payload: { ...payload, expectedRevision: target.revision },
          }),
    );
  };

/**
 * Revokes the session the pending logout is for, bound to its id so a session begun since (in any
 * tab, or by an OIDC callback) is left alone, and clears the flag. Resolves to the failure when the
 * node could not be reached, in which case the flag stays for the next attempt.
 */
async function revokeServerSession(): Promise<{ readonly failure: unknown } | null> {
  const owed = pendingLogout.sessionId;
  if (owed === null) return null;
  try {
    await logoutSession(owed || null);
    if (pendingLogout.sessionId === owed) pendingLogout.clear();
    return null;
  } catch (failure) {
    return { failure };
  }
}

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
 * Starts the initial session probe at module load (before React mounts) so the network round-trip
 * overlaps with initial rendering. Consumed at most once by `SessionProvider.refresh()`.
 */
let eagerSessionProbe: Promise<ClinicianSession> | null =
  typeof window !== "undefined" &&
  !pendingLogout.pending &&
  !new URLSearchParams(window.location.search).has("signin_error")
    ? probe((api) => api.clinician.session())
    : null;
// Suppress unhandled rejection if unmounted before the initial probe is consumed.
eagerSessionProbe?.catch(() => undefined);

/** Registers a callback to warm the signed-in bundle as soon as the initial probe resolves. */
export function onInitialSessionReady(callback: () => void): void {
  eagerSessionProbe?.then(callback, () => undefined);
}

/**
 * The browser session. The node holds it; the app only learns who is signed in from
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
        createEncounterDocs(),
      ),
    [],
  );
  /** Ends the previous session before a new one starts, so a late logout never revokes the new cookie. */
  const ending = useRef<Promise<void>>(Promise.resolve());
  const channel = useRef<{ post: (event: SessionEvent) => void }>({ post: () => undefined });

  const lockedSessionId = useRef<string | null>(null);
  const enter = useCallback(
    (session: ClinicianSession) => {
      const previous = stateRef.current;
      bindSession(session.sessionId);
      // Every entry, OIDC callbacks included: the other tabs check whether their session survived.
      channel.current.post({ type: "signed-in" });
      workspace.bind(session.clinician.id);
      // Already signed in as this clinician (a repeated probe): keep the cache the views observe.
      const queries =
        previous.status === "signed-in" && previous.session.clinician.id === session.clinician.id
          ? previous.queries
          : newQueryClient();
      setState({ status: "signed-in", session, queries });
      // Unlocked by the same clinician: drafts kept (paused) through the lock are saved now.
      if (previous.status === "locked") workspace.resume();
    },
    [workspace],
  );

  const refresh = useCallback(async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      // A lock or sign-out whose logout never reached the node: that session is ended first and
      // never resumed. A session begun since (another tab, an OIDC callback) is then found below.
      if (pendingLogout.pending) {
        eagerSessionProbe = null;
        if (await revokeServerSession()) {
          setState({ status: "signed-out", error: "unreachable" });
          return;
        }
      }
      try {
        const pending = eagerSessionProbe;
        eagerSessionProbe = null;
        const session = await (pending ?? probe((api) => api.clinician.session()));
        // Another tab locked or signed out while the probe was in flight: settle that, then ask again.
        if (pendingLogout.pending) continue;
        enter(session);
        return;
      } catch (error) {
        const kind = classify(error).kind;
        setState({ status: "signed-out", error: kind === "offline" ? "unreachable" : null });
        return;
      }
    }
    setState({ status: "signed-out", error: null });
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
      workspace.clearOpened();
      // A sign-off waiting on a save must not go out once the lock screen shows; the saves still do.
      workspace.cancelSignOffs();
      setState(next);
      if (opts.revoke) {
        // Owed until the node confirms it: a reload, or another tab, revokes it before resuming.
        pendingLogout.mark(current.status === "signed-in" ? current.session.sessionId : null);
        channel.current.post({ type: "ended" });
      }
      const previous = ending.current;
      ending.current = (async () => {
        await previous;
        if (opts.revoke) {
          // Both stay bound to the session being ended: if another tab signed in meanwhile, the saves
          // are refused (kept in memory) and the logout leaves the new session alone.
          await workspace.flushAll();
          await revokeServerSession();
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
      lockedSessionId.current = current.session.sessionId;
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
      const session = await call((api) => api.auth.devLogin({ payload: { clinicianId } }));
      // The node replaced the browser's previous session with this one: no logout is owed any more.
      pendingLogout.clear();
      enter(session);
    },
    [enter, workspace],
  );

  const oidcSignIn = useCallback(async () => {
    await ending.current;
    // Leaving for the provider with the old session still live would let "back" resume it.
    if (pendingLogout.pending) {
      const failed = await revokeServerSession();
      if (failed) throw failed.failure;
    }
    const url = `${nodeBaseUrl.replace(/\/$/, "")}/v1/auth/oidc/start`;
    if (stateRef.current.status === "locked" && workspace.unsavedCount() > 0) window.open(url, "_blank", "noopener");
    else window.location.assign(url);
  }, [workspace]);

  // A fresh login in another tab preserves this tab's in-memory edits. Probe without the
  // expired binding, and never hand those edits to another identity or the old cookie.
  const resumeOidc = useCallback(async () => {
    await ending.current;
    const current = stateRef.current;
    if (current.status !== "locked" || current.method !== "oidc" || pendingLogout.pending) return;
    const next = await createClient({ baseUrl: nodeBaseUrl, credentials: "include" }).clinician.session();
    if (stateRef.current !== current) return;
    if (
      next.method !== "oidc" ||
      next.sessionId === lockedSessionId.current ||
      next.clinician.id !== current.clinician.id ||
      next.clinician.role !== current.clinician.role ||
      next.clinician.organization.id !== current.clinician.organization.id
    )
      throw new Error("Sign in again with the same account to resume.");
    enter(next);
  }, [enter]);

  // Any 401 while signed in means the server ended the session (idle, expiry, revoked elsewhere).
  useEffect(() => onUnauthenticated(() => lock("expired")), [lock]);

  // A logout owed from an offline lock or sign-out goes out as soon as the network is back.
  useEffect(() => {
    const onOnline = () => {
      if (pendingLogout.pending && stateRef.current.status !== "signed-in") {
        ending.current = ending.current.then(async () => {
          if (pendingLogout.pending && stateRef.current.status !== "signed-in") await revokeServerSession();
        });
      }
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, []);

  // Every tab shares the one session cookie: when another tab ends it or signs in as someone else,
  // this tab's view belongs to a session it no longer holds, so it locks (without revoking again).
  useEffect(() => {
    const opened = openSessionChannel((event) => {
      const current = stateRef.current;
      if (current.status !== "signed-in") return;
      if (event.type === "ended") return lock("expired");
      // Another tab entered a session: a bound probe answers 401 (and locks this tab at once) when
      // the cookie no longer holds this tab's session. A stale entry elsewhere changes nothing here.
      void call((api) => api.clinician.session()).catch(() => undefined);
    });
    channel.current = opened;
    return () => {
      opened.close();
      channel.current = { post: () => undefined };
    };
  }, [lock]);

  const api = useMemo<SessionApi>(
    () => ({ state, workspace, refresh, devSignIn, oidcSignIn, resumeOidc, lock, signOut }),
    [state, workspace, refresh, devSignIn, oidcSignIn, resumeOidc, lock, signOut],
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
