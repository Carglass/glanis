import type { QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { I18nProvider, useI18n } from "./i18n/context";
import { createRetryableLazy, LazyChunk } from "./LazyBoundary";
import { watchExpiry } from "./phi/expiring-store";
import { LockScreen } from "./session/LockScreen";
import { AuthCard, SignInPage } from "./session/SignInPage";
import { onInitialSessionReady, SessionProvider, useSession } from "./session/session";

const signedInChunk = createRetryableLazy(() => import("./SignedIn"));
onInitialSessionReady(signedInChunk.preload);
const EMPTY_PROPS: Record<string, never> = {};

export function App() {
  return (
    <I18nProvider>
      <SessionProvider>
        <Root />
      </SessionProvider>
    </I18nProvider>
  );
}

function Root() {
  const { t } = useI18n();
  const { state, workspace } = useSession();
  // Never a patient's name: the title reaches the OS task switcher, history and screen sharing.
  useEffect(() => {
    document.title = t("app.title");
  }, [t]);
  // Opened content past its expiry is wiped before the page can show it again.
  useEffect(() => watchExpiry(workspace.opened, window), [workspace]);
  switch (state.status) {
    case "loading":
      return (
        <AuthCard>
          <p className="muted">{t("signin.loading")}</p>
        </AuthCard>
      );
    case "signed-out":
      return <SignInPage error={state.error} onPreloadWorkspace={signedInChunk.preload} />;
    case "locked":
      return <LockScreen state={state} onPreloadWorkspace={signedInChunk.preload} />;
    case "signed-in": {
      const key = mountKey(state.queries);
      // A new query client remounts every view: an observer never outlives the cache it reads.
      return (
        <LazyChunk
          key={key}
          chunk={signedInChunk}
          props={EMPTY_PROPS}
          resetKey={key}
          loading={
            <AuthCard>
              <p className="muted">{t("signin.loading")}</p>
            </AuthCard>
          }
          errorFallback={(retry) => (
            <AuthCard>
              <p className="error" role="alert">
                Could not load the clinician workspace. Check your connection and try again.
              </p>
              <div className="row-actions">
                <button type="button" className="primary" onClick={retry}>
                  Try again
                </button>
                <button type="button" onClick={() => window.location.reload()}>
                  Reload page
                </button>
              </div>
            </AuthCard>
          )}
        />
      );
    }
  }
}

const mountKeys = new WeakMap<QueryClient, number>();
let nextMountKey = 0;
const mountKey = (client: QueryClient): number => {
  let key = mountKeys.get(client);
  if (key === undefined) {
    key = nextMountKey++;
    mountKeys.set(client, key);
  }
  return key;
};
