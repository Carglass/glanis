import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { classify } from "../api/runtime";
import { useI18n } from "../i18n/context";
import { idleLockMs } from "./idle";
import { AuthCard } from "./SignInPage";
import { type SessionState, useSession } from "./session";

/**
 * Nothing about any patient is rendered here. Unlocking means authenticating again: a new
 * development sign-in for the same account, or the identity provider with `prompt=login`.
 */
export function LockScreen({ state }: { state: Extract<SessionState, { status: "locked" }> }) {
  const { t } = useI18n();
  const { workspace, devSignIn, oidcSignIn, signOut } = useSession();
  useSyncExternalStore(workspace.subscribe, workspace.snapshot);
  const unsaved = workspace.unsavedDrafts().length;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unlockButton = useRef<HTMLButtonElement>(null);
  // Keyboard-first: Enter unlocks straight away.
  useEffect(() => unlockButton.current?.focus(), []);
  const reason =
    state.reason === "idle"
      ? idleLockMs(null) < 60_000
        ? t("lock.reason.idleSeconds", { count: Math.round(idleLockMs(null) / 1000) })
        : t("lock.reason.idle", { count: Math.round(idleLockMs(null) / 60_000) })
      : state.reason === "manual"
        ? t("lock.reason.manual")
        : t("lock.reason.expired");
  // Unlocking through the identity provider leaves this page, and with it the drafts held in memory.
  const unlockReloads = state.method === "oidc";
  const unlock = () => {
    if (unlockReloads && unsaved > 0 && !window.confirm(t("lock.unlockUnsaved", { count: unsaved }))) return;
    setBusy(true);
    setError(null);
    (state.method === "oidc" ? oidcSignIn() : devSignIn(state.clinician.id))
      .catch((e: unknown) => setError(classify(e).message))
      .finally(() => setBusy(false));
  };
  return (
    <AuthCard title={t("lock.heading")}>
      <p className="muted">{reason}</p>
      {unsaved > 0 && (
        <p className="notice">{t(unlockReloads ? "lock.unsavedOidc" : "lock.unsaved", { count: unsaved })}</p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <button ref={unlockButton} type="button" className="primary" onClick={unlock} disabled={busy}>
        {t("lock.unlockAs", { name: state.clinician.displayName })}
      </button>
      <button
        type="button"
        className="link"
        onClick={() => {
          if (unsaved > 0 && !window.confirm(t("shell.signOutUnsaved", { count: unsaved }))) return;
          void signOut();
        }}
      >
        {t("lock.switchUser")}
      </button>
    </AuthCard>
  );
}
