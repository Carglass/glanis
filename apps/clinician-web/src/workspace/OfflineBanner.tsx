import { useSyncExternalStore } from "react";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";

/**
 * Shown while any draft could not be saved (connection lost, gateway down, or refused). The edits
 * live in this tab's memory only, never in browser storage, so the clinician must know.
 */
export function OfflineBanner() {
  const { t } = useI18n();
  const { workspace } = useSignedIn();
  useSyncExternalStore(workspace.subscribe, workspace.snapshot);
  const failing = workspace
    .unsavedDrafts()
    .filter((d) => d.getState().status === "offline" || d.getState().status === "error");
  if (failing.length === 0) return null;
  return (
    <div className="offline-banner" role="alert">
      <span>{t("offline.banner", { count: failing.length })}</span>
      <button type="button" className="small" onClick={() => workspace.retryAll()}>
        {t("offline.retry")}
      </button>
    </div>
  );
}
