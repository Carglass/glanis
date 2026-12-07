import { useI18n } from "../i18n/context";
import { modKey } from "./keys";

export function Home() {
  const { t } = useI18n();
  return <div className="empty">{t("home.empty", { shortcut: `${modKey}K` })}</div>;
}
