import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { I18nProvider, useI18n } from "./i18n/context";
import { watchExpiry } from "./phi/expiring-store";
import { createAppRouter } from "./router";
import { LockScreen } from "./session/LockScreen";
import { SignInPage } from "./session/SignInPage";
import { SessionProvider, useSession, useSignedIn } from "./session/session";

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
      return <div className="empty">{t("signin.loading")}</div>;
    case "signed-out":
      return <SignInPage error={state.error} />;
    case "locked":
      return <LockScreen state={state} />;
    case "signed-in":
      // A new query client remounts every view: an observer never outlives the cache it reads.
      return <SignedIn key={mountKey(state.queries)} />;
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

/** Mounted only while signed in: locking or signing out unmounts every view, router included. */
function SignedIn() {
  const { queries } = useSignedIn();
  const [router] = useState(createAppRouter);
  return (
    <QueryClientProvider client={queries}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}
