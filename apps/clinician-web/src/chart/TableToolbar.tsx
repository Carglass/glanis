import { CATEGORY_IDS, type CategoryId } from "@glanis/domain";
import { getRouteApi } from "@tanstack/react-router";
import type { SortingState } from "@tanstack/react-table";
import { useId } from "react";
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
export function sortingFor(sort: Sort, dateColumn: string, titleColumn: string): SortingState {
  switch (sort) {
    case "newest":
      return [{ id: dateColumn, desc: true }];
    case "oldest":
      return [{ id: dateColumn, desc: false }];
    case "category":
      return [
        { id: "category", desc: false },
        { id: dateColumn, desc: true },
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
  const id = useId();
  const setSearch = (patch: { cat?: CategoryId | undefined; sort?: Sort | undefined }) =>
    void navigate({
      search: (prev) => {
        const next = { ...prev, ...patch };
        if (next.cat === undefined) delete next.cat;
        if (next.sort === undefined) delete next.sort;
        return next;
      },
      replace: true,
    });
  return (
    <div className="table-toolbar">
      <label className="grow">
        {t("table.filter")}
        <input type="search" value={props.filter} onChange={(e) => props.onFilter(e.target.value)} autoComplete="off" />
      </label>
      <label htmlFor={`${id}-cat`}>
        {t("table.category")}
        <select
          id={`${id}-cat`}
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
      <label htmlFor={`${id}-sort`}>
        {t("table.sort")}
        <select
          id={`${id}-sort`}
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
