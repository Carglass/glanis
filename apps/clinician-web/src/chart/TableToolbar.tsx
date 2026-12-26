import { CATEGORY_IDS, type CategoryId } from "@glanis/domain";
import { getRouteApi } from "@tanstack/react-router";
import type { SortingState } from "@tanstack/react-table";
import { useI18n } from "../i18n/context";
import type { MessageKey } from "../i18n/messages";
import { SORTS, type Sort } from "../search";

const route = getRouteApi("/patients/$subject");

const SORT_LABELS: Record<Sort, MessageKey> = {
  newest: "table.sort.newest",
  oldest: "table.sort.oldest",
  category: "table.sort.category",
  title: "table.sort.title",
};

/** The sort choice as table state; `titleColumn` is the column the "title" choice sorts by. */
export function sortingFor(sort: Sort, titleColumn: string): SortingState {
  switch (sort) {
    case "newest":
      return [{ id: "signedOff", desc: true }];
    case "oldest":
      return [{ id: "signedOff", desc: false }];
    case "category":
      return [
        { id: "category", desc: false },
        { id: "signedOff", desc: true },
      ];
    case "title":
      return [{ id: titleColumn, desc: false }];
  }
}

/**
 * Category and sort live in the URL (enumerations, shareable, survive reload); the free-text filter
 * stays in component state and never reaches the address bar.
 */
export function TableToolbar(props: { filter: string; onFilter: (value: string) => void; titleLabel?: MessageKey }) {
  const { t, category } = useI18n();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const setSearch = (patch: { cat?: CategoryId | undefined; sort?: Sort | undefined }) =>
    void navigate({
      search: (prev) => ({ ...prev, ...patch }),
      replace: true,
    });
  return (
    <div className="table-toolbar">
      <label className="grow">
        {t("table.filter")}
        <input type="search" value={props.filter} onChange={(e) => props.onFilter(e.target.value)} autoComplete="off" />
      </label>
      <label>
        {t("table.category")}
        <select
          value={search.cat ?? ""}
          onChange={(e) => setSearch({ cat: e.target.value ? (e.target.value as CategoryId) : undefined })}
        >
          <option value="">{t("table.allCategories")}</option>
          {CATEGORY_IDS.map((c) => (
            <option key={c} value={c}>
              {category(c)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t("table.sort")}
        <select
          value={search.sort ?? "newest"}
          onChange={(e) => setSearch({ sort: e.target.value === "newest" ? undefined : (e.target.value as Sort) })}
        >
          {SORTS.map((s) => (
            <option key={s} value={s}>
              {s === "title" && props.titleLabel ? t(props.titleLabel) : t(SORT_LABELS[s])}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

export function useTableView() {
  const search = route.useSearch();
  return { cat: search.cat, sort: search.sort ?? ("newest" as Sort) };
}
