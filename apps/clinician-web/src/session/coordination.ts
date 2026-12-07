import type { ClinicianId } from "@glanis/domain";

/**
 * State shared between this origin's tabs. It never holds a credential (the session stays an
 * `HttpOnly` cookie) or anything about a patient: only a "logout still owed" flag and session events.
 */

const PENDING_LOGOUT_KEY = "glanis.pendingLogout";

/**
 * A lock or sign-out whose server-side logout has not gone through yet (the node was unreachable),
 * with the id (not a credential) of the session it ends. While set, that session may still be live:
 * a reload must revoke it before showing anything, and only it, never a session begun since.
 */
/** This page's copy, for when storage is unavailable (the logout is still owed while it stays open). */
let owedHere: string | null = null;

export const pendingLogout = {
  mark(sessionId: string | null): void {
    owedHere = sessionId ?? "";
    try {
      localStorage.setItem(PENDING_LOGOUT_KEY, sessionId ?? "");
    } catch {
      // Storage disabled: the logout is still retried while this page stays open.
    }
  },
  clear(): void {
    owedHere = null;
    try {
      localStorage.removeItem(PENDING_LOGOUT_KEY);
    } catch {
      // Nothing was stored.
    }
  },
  get pending(): boolean {
    return this.sessionId !== null;
  },
  /** The session the owed logout is for (`""` if unknown), or `null` when none is owed. */
  get sessionId(): string | null {
    try {
      return localStorage.getItem(PENDING_LOGOUT_KEY) ?? owedHere;
    } catch {
      return owedHere;
    }
  },
};

/** What one tab tells the others: all of them share the one session cookie. */
export type SessionEvent =
  | { readonly type: "signed-in"; readonly clinicianId: ClinicianId }
  | { readonly type: "ended" };

const isSessionEvent = (data: unknown): data is SessionEvent => {
  if (typeof data !== "object" || data === null) return false;
  const event = data as { type?: unknown; clinicianId?: unknown };
  return event.type === "ended" || (event.type === "signed-in" && typeof event.clinicianId === "string");
};

/** A same-origin channel between tabs; inert where `BroadcastChannel` is unavailable. */
export function openSessionChannel(onEvent: (event: SessionEvent) => void): {
  readonly post: (event: SessionEvent) => void;
  readonly close: () => void;
} {
  if (typeof BroadcastChannel === "undefined") return { post: () => undefined, close: () => undefined };
  const channel = new BroadcastChannel("glanis.session");
  channel.onmessage = (message: MessageEvent<unknown>) => {
    if (isSessionEvent(message.data)) onEvent(message.data);
  };
  return { post: (event) => channel.postMessage(event), close: () => channel.close() };
}
