import { CATEGORIES, type CategoryId, LABEL_DISPLAY_NAMES, PURPOSE_DISPLAY_NAMES } from "@glanis/domain";

export const categoryName = (c: CategoryId) => CATEGORIES[c].displayName;
export const LABEL_NAMES = LABEL_DISPLAY_NAMES;
export const PURPOSE_NAMES = PURPOSE_DISPLAY_NAMES;

export const formatDateTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
/** Date-only values (YYYY-MM-DD) are calendar dates, not instants: never shift them by time zone. */
export const formatDate = (iso: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(iso);
  return d.toLocaleDateString(undefined, { dateStyle: "medium" });
};
