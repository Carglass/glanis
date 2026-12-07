import type { ClinicianId } from "@glanis/domain";

/**
 * State shared between this origin's tabs. It never holds a credential (the session stays an
 * `HttpOnly` cookie) or anything about a patient: only a "logout still owed" flag and session events.
 */

const PENDING_LOGOUT_KEY = "glanis.pendingLogout";

/**
 * A lock or sign-out whose server-side logout has not gone through yet (the node was unreachable).
 * While set, the session cookie may still be live: a reload must revoke it before showing anything.
 */
export const pendingLogout = {
  mark(): void {
    try {
      localStorage.setItem(PENDING_LOGOUT_KEY, "1");
    } catch {
      // Storage disabled: the logout is still retried while this page stays open.
    }
  },
  clear(): void {
    try {
      localStorage.removeItem(PENDING_LOGOUT_KEY);
    } catch {
      // Nothing was stored.
    }
  },
  get pending(): boolean {
    try {
      return localStorage.getItem(PENDING_LOGOUT_KEY) !== null;
    } catch {
      return false;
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
