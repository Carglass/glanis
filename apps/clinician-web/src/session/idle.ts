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
  ) {
    this.lastActivity = now();
    this.lastPing = now();
  }

  activity(): void {
    this.lastActivity = this.now();
  }

  get deadline(): number {
    return this.lastActivity + this.timeoutMs;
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
  const ceiling = serverIdleSeconds === null ? Number.POSITIVE_INFINITY : Math.max(30, serverIdleSeconds - 60);
  return Math.min(seconds, ceiling) * 1000;
}

/**
 * Calls `onIdle` once `timeoutMs` pass without keyboard or pointer activity. While the clinician
 * is active, `onKeepAlive` runs every few minutes so the server session does not idle out under a
 * clinician who is reading without making requests.
 */
export function useIdleLock(timeoutMs: number, onIdle: () => void, onKeepAlive: () => void): void {
  const callbacks = useRef({ onIdle, onKeepAlive });
  callbacks.current = { onIdle, onKeepAlive };
  useEffect(() => {
    const timer = new IdleTimer(timeoutMs);
    const keepAliveMs = Math.min(5 * 60_000, timeoutMs);
    const check = () => {
      if (timer.expired()) callbacks.current.onIdle();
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
    const interval = setInterval(check, 5_000);
    return () => {
      for (const event of ACTIVITY_EVENTS) window.removeEventListener(event, onActivity, { capture: true });
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
      clearInterval(interval);
    };
  }, [timeoutMs]);
}
