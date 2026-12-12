import { Navigate } from "@tanstack/react-router";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { modKey } from "./keys";

export function Home() {
  const { t } = useI18n();
  const { session } = useSignedIn();
  if (session.clinician.role === "admin") return <Navigate to="/practice" replace />;
  if (session.clinician.role === "receptionist") return <Navigate to="/schedule" replace />;
  if (session.clinician.role === "nurse") return <Navigate to="/clinic/tracker" replace />;
  return <div className="empty">{t("home.empty", { shortcut: `${modKey}K` })}</div>;
}
