import { useEffect, useRef } from "react";

const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart", "pointermove"] as const;

/**
 * An idle deadline on the wall clock. Background tabs throttle timers, so the deadline is also
 * checked whenever the page becomes visible or focused again: a workspace left open past its idle
 * limit locks before it can be seen.
 */
export class IdleTimer {
  private lastActivity: number;
  private lastPing: number;

  constructor(
    private readonly timeoutMs: number,
    private readonly now: () => number = Date.now,
    private readonly expiresAt = Number.POSITIVE_INFINITY,
  ) {
    this.lastActivity = now();
    this.lastPing = now();
  }

  activity(): void {
    this.lastActivity = this.now();
  }

  get deadline(): number {
    return Math.min(this.lastActivity + this.timeoutMs, this.expiresAt);
  }

  expired(): boolean {
    return this.now() >= this.deadline;
  }

  /** Whether an active clinician's server session should be kept alive now (at most once per `intervalMs`). */
  shouldPing(intervalMs: number): boolean {
    const now = this.now();
    if (now - this.lastActivity > intervalMs || now - this.lastPing < intervalMs) return false;
    this.lastPing = now;
    return true;
  }
}

/** The client's idle lock, shorter than the server's idle timeout so the workspace locks first. */
export function idleLockMs(serverIdleSeconds: number | null): number {
  const configured = Number(import.meta.env.VITE_GLANIS_IDLE_LOCK_SECONDS ?? 600);
  const seconds = Number.isFinite(configured) && configured > 0 ? configured : 600;
  const ceiling =
    serverIdleSeconds === null ? Number.POSITIVE_INFINITY : Math.max(serverIdleSeconds / 2, serverIdleSeconds - 60);
  return Math.min(seconds, ceiling) * 1000;
}

/**
 * Calls `onIdle` once `timeoutMs` pass without keyboard or pointer activity. While the clinician
 * is active, `onKeepAlive` runs every few minutes so the server session does not idle out under a
 * clinician who is reading without making requests.
 */
export function useIdleLock(
  timeoutMs: number,
  expiresAt: string | null,
  onIdle: (reason: "idle" | "expired") => void,
  onKeepAlive: () => void,
): void {
  const callbacks = useRef({ onIdle, onKeepAlive });
  callbacks.current = { onIdle, onKeepAlive };
  useEffect(() => {
    const absolute = expiresAt === null ? Number.POSITIVE_INFINITY : Date.parse(expiresAt);
    const timer = new IdleTimer(timeoutMs, Date.now, absolute);
    const keepAliveMs = Math.min(5 * 60_000, timeoutMs);
    let alarm: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      clearTimeout(alarm);
      if (timer.expired()) callbacks.current.onIdle(Date.now() >= absolute ? "expired" : "idle");
      else alarm = setTimeout(check, Math.min(2_147_483_647, Math.max(0, timer.deadline - Date.now())));
    };
    const onActivity = () => {
      // A page hidden past its deadline locks on return, whatever the first event is.
      if (timer.expired()) return check();
      timer.activity();
      if (timer.shouldPing(keepAliveMs)) callbacks.current.onKeepAlive();
    };
    for (const event of ACTIVITY_EVENTS) window.addEventListener(event, onActivity, { passive: true, capture: true });
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pageshow", check);
    check();
    return () => {
      for (const event of ACTIVITY_EVENTS) window.removeEventListener(event, onActivity, { capture: true });
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pageshow", check);
      clearTimeout(alarm);
    };
  }, [timeoutMs, expiresAt]);
}
