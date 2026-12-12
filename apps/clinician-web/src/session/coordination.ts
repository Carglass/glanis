/**
 * State shared between this origin's tabs. It never holds a credential (the session stays an
 * `HttpOnly` cookie) or anything about a patient: only a "logout still owed" flag and session events.
 */

const PENDING_LOGOUT_KEY = "glanis.pendingLogout";

/** This page's copy, for when storage is unavailable (the logout is still owed while it stays open). */
let owedHere: string | null = null;

/**
 * A lock or sign-out whose server-side logout has not gone through yet (the node was unreachable),
 * with the id (not a credential) of the session it ends. While set, that session may still be live:
 * a reload must revoke it before showing anything, and only it, never a session begun since.
 */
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

/** No clinician, patient or session identifiers are needed to signal a change. */
export interface SessionEvent {
  readonly type: "signed-in" | "ended";
}
const CHANNEL = "glanis.session";

export function openSessionChannel(onEvent: (event: SessionEvent) => void): {
  readonly post: (event: SessionEvent) => void;
  readonly close: () => void;
} {
  const receive = (type: unknown) => {
    if (type === "ended" || type === "signed-in") onEvent({ type });
  };
  let channel: BroadcastChannel | undefined;
  try {
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = (message: MessageEvent<unknown>) => receive(message.data);
  } catch {
    // Unavailable or blocked by browser policy. Use localStorage events below.
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === CHANNEL) receive(event.newValue);
  };
  window.addEventListener("storage", onStorage);
  return {
    post: ({ type }) => {
      if (channel) return channel.postMessage(type);
      try {
        localStorage.setItem(CHANNEL, type);
        localStorage.removeItem(CHANNEL);
      } catch {
        // Both transports disabled. The next bound request still checks the cookie.
      }
    },
    close: () => {
      channel?.close();
      window.removeEventListener("storage", onStorage);
    },
  };
}
