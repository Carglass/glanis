import { Outlet } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { call } from "../api/runtime";
import { useI18n } from "../i18n/context";
import { createRetryableLazy, LazyChunk } from "../LazyBoundary";
import { idleLockMs, useIdleLock } from "../session/idle";
import { useSignedIn } from "../session/session";
import { isMac, modKey } from "./keys";
import { OfflineBanner } from "./OfflineBanner";
import { Sidebar } from "./Sidebar";
import { TabStrip } from "./TabStrip";

const commandPaletteChunk = createRetryableLazy(() =>
  import("./CommandPalette").then((m) => ({ default: m.CommandPalette })),
);

export function Shell() {
  const { t } = useI18n();
  const { session, workspace, lock, signOut } = useSignedIn();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const findsPatients = session.clinician.role !== "admin";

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
      if (key === "k" && !e.shiftKey && findsPatients) {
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
  }, [lock, workspace, findsPatients]);

  return (
    <div className="workspace">
      <Sidebar onSignOut={confirmSignOut} />
      <div className="main-area">
        <header className="topbar">
          <TabStrip />
          <div className="topbar-actions">
            {findsPatients && (
              <button
                type="button"
                className="small"
                onPointerEnter={commandPaletteChunk.preload}
                onFocus={commandPaletteChunk.preload}
                onClick={() => setPaletteOpen(true)}
              >
                {t("shell.commands")} <kbd>{modKey}K</kbd>
              </button>
            )}
            <button type="button" className="small" onClick={() => lock("manual")}>
              {t("shell.lock")} <kbd>{modKey}⇧L</kbd>
            </button>
          </div>
        </header>
        <OfflineBanner />
        <main className="main">
          <Outlet />
        </main>
      </div>
      {paletteOpen && (
        <LazyChunk
          chunk={commandPaletteChunk}
          props={{ onOpenChange: setPaletteOpen, onSignOut: confirmSignOut }}
          loading={null}
          errorFallback={(retry) => (
            <PaletteErrorDialog label={t("shell.commands")} onRetry={retry} onClose={() => setPaletteOpen(false)} />
          )}
        />
      )}
    </div>
  );
}

/** Native modal `<dialog>` traps focus and restores it on close without importing Radix into Shell. */
function PaletteErrorDialog({
  label,
  onRetry,
  onClose,
}: {
  readonly label: string;
  readonly onRetry: () => void;
  readonly onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className="palette-error-dialog card stack"
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <p className="error" role="alert">
        Could not load the command palette. Check your connection and try again.
      </p>
      <div className="row-actions">
        <button type="button" className="small primary" onClick={onRetry}>
          Try again
        </button>
        <button type="button" className="small" onClick={() => window.location.reload()}>
          Reload page
        </button>
        <button type="button" className="small" onClick={onClose}>
          Close
        </button>
      </div>
    </dialog>
  );
}
