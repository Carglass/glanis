import type { AuthProviders, DevClinicianAccount } from "@glanis/api-contract";
import type { ClinicianId } from "@glanis/domain";
import { type ReactNode, useEffect, useState } from "react";
import { classify, probe } from "../api/runtime";
import { useI18n } from "../i18n/context";
import type { MessageKey } from "../i18n/messages";
import { type SignInError, useSession } from "./session";

interface Methods {
  readonly providers: AuthProviders;
  readonly accounts: readonly DevClinicianAccount[];
}

function useSignInMethods(): { methods: Methods | null; failed: boolean } {
  const [methods, setMethods] = useState<Methods | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    (async () => {
      const providers = await probe((api) => api.auth.providers());
      const accounts = providers.devLogin
        ? (await probe((api) => api.public.devClinicians())).clinicians
        : ([] as readonly DevClinicianAccount[]);
      if (live) setMethods({ providers, accounts });
    })().catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, []);
  return { methods, failed };
}

export function AuthCard({ title, children }: { title?: string; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <main className="signin">
      <div className="signin-card">
        <div className="brand">
          <span className="brand-mark" aria-hidden />
          {t("app.brand")}
        </div>
        {title && <h1>{title}</h1>}
        {children}
      </div>
    </main>
  );
}

export function SignInPage({
  error,
  onPreloadWorkspace,
}: {
  error: SignInError | null;
  onPreloadWorkspace?: () => void;
}) {
  const { t } = useI18n();
  const { devSignIn, oidcSignIn } = useSession();
  const { methods, failed } = useSignInMethods();
  const [busy, setBusy] = useState<ClinicianId | null>(null);
  const [devError, setDevError] = useState<string | null>(null);
  const shownError =
    error === "unreachable" || failed
      ? t("error.offline")
      : error
        ? t(`signin.error.${error}` as MessageKey)
        : devError;
  return (
    <AuthCard title={t("signin.heading")}>
      {shownError && (
        <p className="error" role="alert">
          {shownError}
        </p>
      )}
      {methods === null && !failed && <p className="muted">{t("signin.loading")}</p>}
      {methods?.providers.oidc && (
        <button
          type="button"
          className="primary"
          onPointerEnter={onPreloadWorkspace}
          onFocus={onPreloadWorkspace}
          onClick={() => {
            setDevError(null);
            oidcSignIn().catch((e: unknown) => setDevError(classify(e).message));
          }}
        >
          {t("signin.oidc")}
        </button>
      )}
      {methods && methods.accounts.length > 0 && (
        <>
          <p className="muted">{t("signin.devHint")}</p>
          <ul className="account-list">
            {methods.accounts.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  disabled={busy !== null}
                  onPointerEnter={onPreloadWorkspace}
                  onFocus={onPreloadWorkspace}
                  onClick={() => {
                    onPreloadWorkspace?.();
                    setBusy(c.id);
                    setDevError(null);
                    devSignIn(c.id)
                      .catch((e: unknown) => setDevError(classify(e).message))
                      .finally(() => setBusy(null));
                  }}
                >
                  <strong>{c.displayName}</strong>
                  <span>
                    {c.role} · {c.organizationName}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {methods && !methods.providers.oidc && methods.accounts.length === 0 && (
        <p className="muted">{t("signin.none")}</p>
      )}
    </AuthCard>
  );
}
