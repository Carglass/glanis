import {
  type ColumnDef,
  columnFilteringFeature,
  createColumnHelper,
  createFilteredRowModel,
  createSortedRowModel,
  filterFn_includesString,
  globalFilteringFeature,
  type RowData,
  rowSortingFeature,
  type SortingState,
  sortFn_basic,
  sortFn_text,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useRef } from "react";

/** The table features every records table uses (module scope: stable across renders). */
export const recordFeatures = tableFeatures({
  rowSortingFeature,
  columnFilteringFeature,
  globalFilteringFeature,
  sortedRowModel: createSortedRowModel(),
  filteredRowModel: createFilteredRowModel(),
  sortFns: { basic: sortFn_basic, text: sortFn_text },
  filterFns: { includesString: filterFn_includesString },
});
export type RecordFeatures = typeof recordFeatures;

export const recordColumns = <T extends RowData>() => createColumnHelper<RecordFeatures, T>();

export interface DataTableProps<T extends RowData> {
  readonly label: string;
  readonly data: readonly T[];
  // biome-ignore lint/suspicious/noExplicitAny: column value types differ per column
  readonly columns: readonly ColumnDef<RecordFeatures, T, any>[];
  readonly getRowId: (row: T) => string;
  readonly sorting: SortingState;
  readonly globalFilter: string;
  readonly emptyText: string;
  /** Rendered with the number of rows left after filtering, e.g. "12 of 300 entries". */
  readonly footer?: (shown: number) => string;
}

/**
 * A sorted, filtered and virtualized table: only the rows in (and near) the viewport are in the
 * DOM, so a chart with thousands of entries stays fast. Rows measure their own height, since
 * entries wrap. `aria-rowcount` and `aria-rowindex` keep the full size available to screen readers.
 */
export function DataTable<T extends RowData>(props: DataTableProps<T>) {
  const table = useTable({
    features: recordFeatures,
    columns: props.columns as ColumnDef<RecordFeatures, T, unknown>[],
    data: props.data as T[],
    getRowId: props.getRowId,
    state: { sorting: props.sorting, globalFilter: props.globalFilter },
    globalFilterFn: "includesString",
  });
  const rows = table.getRowModel().rows;
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 52,
    overscan: 8,
  });
  const items = virtualizer.getVirtualItems();
  const paddingTop = items[0]?.start ?? 0;
  const paddingBottom = items.length > 0 ? virtualizer.getTotalSize() - (items[items.length - 1]?.end ?? 0) : 0;
  const columnCount = table.getAllLeafColumns().length;

  return (
    <div className="data-table">
      <div className="table-scroll" ref={scrollRef}>
        <table aria-label={props.label} aria-rowcount={rows.length + 1}>
          <thead>
            {table.getHeaderGroups().map((group) => (
              <tr key={group.id} aria-rowindex={1}>
                {group.headers.map((header) => {
                  const sorted = header.column.getIsSorted();
                  return (
                    <th
                      key={header.id}
                      scope="col"
                      aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}
                    >
                      {header.isPlaceholder ? null : <table.FlexRender header={header} />}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody>
            {paddingTop > 0 && (
              <tr aria-hidden className="spacer">
                <td colSpan={columnCount} style={{ height: paddingTop }} />
              </tr>
            )}
            {items.map((item) => {
              const row = rows[item.index];
              if (!row) return null;
              return (
                <tr
                  key={row.id}
                  data-index={item.index}
                  ref={virtualizer.measureElement}
                  aria-rowindex={item.index + 2}
                >
                  {row.getAllCells().map((cell) => (
                    <td key={cell.id}>
                      <table.FlexRender cell={cell} />
                    </td>
                  ))}
                </tr>
              );
            })}
            {paddingBottom > 0 && (
              <tr aria-hidden className="spacer">
                <td colSpan={columnCount} style={{ height: paddingBottom }} />
              </tr>
            )}
          </tbody>
        </table>
        {rows.length === 0 && <p className="muted table-empty">{props.emptyText}</p>}
      </div>
      {props.footer && (
        <p className="muted small-text table-footer" aria-live="polite">
          {props.footer(rows.length)}
        </p>
      )}
    </div>
  );
}
