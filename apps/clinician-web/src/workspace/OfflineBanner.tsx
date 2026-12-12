import { Link } from "@tanstack/react-router";
import { useSyncExternalStore } from "react";
import { useEncounterText } from "../encounters/messages";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";

/**
 * Shown while any draft could not be saved (connection lost, gateway down, or refused). The edits
 * live in this tab's memory only, never in browser storage, so the clinician must know. Encounter
 * edits in conflict (or closed meanwhile) cannot be retried: they link to the encounter to resolve.
 */
export function OfflineBanner() {
  const { t } = useI18n();
  const { et } = useEncounterText();
  const { workspace } = useSignedIn();
  useSyncExternalStore(workspace.subscribe, workspace.snapshot);
  const failing = workspace
    .unsavedDrafts()
    .filter((d) => d.getState().status === "offline" || d.getState().status === "error");
  const count = failing.length + (workspace.encounters?.unsavedEncounters(true).length ?? 0);
  const unresolved = workspace.encounters?.unresolvedEncounters() ?? [];
  if (count === 0 && unresolved.length === 0) return null;
  return (
    <div className="offline-banner" role="alert">
      {count > 0 && (
        <>
          <span>{t("offline.banner", { count })}</span>
          <button type="button" className="small" onClick={() => workspace.retryAll()}>
            {t("offline.retry")}
          </button>
        </>
      )}
      {unresolved.length > 0 && (
        <span>
          {et("save.conflictBanner", { count: unresolved.length })}
          {unresolved.map((encounterId) => (
            <Link key={encounterId} to="/encounters/$encounterId" params={{ encounterId }} className="small">
              {" "}
              {et("save.conflictOpen")}
            </Link>
          ))}
        </span>
      )}
    </div>
  );
}
