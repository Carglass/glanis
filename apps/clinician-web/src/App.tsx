import type { QueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect } from "react";
import { I18nProvider, useI18n } from "./i18n/context";
import { watchExpiry } from "./phi/expiring-store";
import { LockScreen } from "./session/LockScreen";
import { AuthCard, SignInPage } from "./session/SignInPage";
import { onInitialSessionReady, SessionProvider, useSession } from "./session/session";

const loadSignedIn = () => import("./SignedIn");
const SignedIn = lazy(loadSignedIn);
const preloadSignedIn = () => {
  void loadSignedIn();
};
onInitialSessionReady(preloadSignedIn);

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
      return <SignInPage error={state.error} onPreloadWorkspace={preloadSignedIn} />;
    case "locked":
      return <LockScreen state={state} onPreloadWorkspace={preloadSignedIn} />;
    case "signed-in":
      // A new query client remounts every view: an observer never outlives the cache it reads.
      return (
        <Suspense fallback={<div className="empty">{t("signin.loading")}</div>}>
          <SignedIn key={mountKey(state.queries)} />
        </Suspense>
      );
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
