import { Outlet } from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { call } from "../api/runtime";
import { useI18n } from "../i18n/context";
import { idleLockMs, useIdleLock } from "../session/idle";
import { useSignedIn } from "../session/session";
import { isMac, modKey } from "./keys";
import { OfflineBanner } from "./OfflineBanner";
import { PatientSidebar } from "./PatientSidebar";
import { TabStrip } from "./TabStrip";

const loadCommandPalette = () => import("./CommandPalette");
const LazyCommandPalette = lazy(() => loadCommandPalette().then((m) => ({ default: m.CommandPalette })));
const preloadCommandPalette = () => {
  void loadCommandPalette();
};

export function Shell() {
  const { t } = useI18n();
  const { session, workspace, lock, signOut } = useSignedIn();
  const [paletteOpen, setPaletteOpen] = useState(false);

  useIdleLock(
    idleLockMs(session.idleTimeoutSeconds),
    session.expiresAt,
    lock,
    // The keepalive also notices a cookie that now belongs to someone else (another tab signed in).
    () =>
      void call((api) => api.clinician.session())
        .then((current) => {
          if (current.clinician.id !== session.clinician.id) lock("expired");
        })
        .catch(() => undefined),
  );

  const confirmSignOut = useCallback(() => {
    const unsaved = workspace.unsavedCount();
    // Signing out wipes the workspace: say so when that would drop edits the server does not hold.
    if (unsaved > 0 && !window.confirm(t("shell.signOutUnsaved", { count: unsaved }))) return;
    void signOut();
  }, [workspace, signOut, t]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = isMac ? e.metaKey : e.ctrlKey;
      if (!mod || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === "k" && !e.shiftKey) {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      } else if (key === "l" && e.shiftKey) {
        e.preventDefault();
        lock("manual");
      }
    };
    const warnOnExit = (event: BeforeUnloadEvent) => {
      if (workspace.unsavedCount() > 0) event.preventDefault();
    };
    window.addEventListener("beforeunload", warnOnExit);
    // Connectivity is back: retry unsaved drafts at once instead of waiting for the backoff.
    const onOnline = () => workspace.retryAll();
    window.addEventListener("keydown", onKey);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("beforeunload", warnOnExit);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("online", onOnline);
    };
  }, [lock, workspace]);

  return (
    <div className="workspace">
      <PatientSidebar />
      <div className="main-area">
        <header className="topbar">
          <TabStrip />
          <div className="topbar-actions">
            <button
              type="button"
              className="small"
              onPointerEnter={preloadCommandPalette}
              onFocus={preloadCommandPalette}
              onClick={() => setPaletteOpen(true)}
            >
              {t("shell.commands")} <kbd>{modKey}K</kbd>
            </button>
            <button type="button" className="small" onClick={() => lock("manual")}>
              {t("shell.lock")} <kbd>{modKey}⇧L</kbd>
            </button>
            <button type="button" className="small" onClick={confirmSignOut}>
              {t("shell.signOut")}
            </button>
          </div>
        </header>
        <OfflineBanner />
        <main className="main">
          <Outlet />
        </main>
      </div>
      {paletteOpen && (
        <Suspense fallback={null}>
          <LazyCommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} onSignOut={confirmSignOut} />
        </Suspense>
      )}
    </div>
  );
}
