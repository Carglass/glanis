import type { Chart } from "@glanis/api-contract";
import { useMemo, useState } from "react";
import { useI18n } from "../i18n/context";
import { DataTable, recordColumns } from "./DataTable";
import { sortingFor, TableToolbar, useTableView } from "./TableToolbar";

type OwnRecord = Chart["records"][number];

const col = recordColumns<OwnRecord>();

/** The organisation's own signed-off entries for this patient. */
export function RecordSection({ records }: { records: Chart["records"] }) {
  const i18n = useI18n();
  const { t } = i18n;
  const view = useTableView();
  const [filter, setFilter] = useState("");
  const columns = useMemo(
    () => [
      col.accessor((r) => i18n.category(r.header.body.category), {
        id: "category",
        header: () => t("table.col.category"),
        sortFn: "text",
        cell: (info) => <span className="cat">{info.getValue()}</span>,
      }),
      col.accessor((r) => `${r.content.title}\n${r.content.text ?? ""}`, {
        id: "title",
        header: () => t("table.col.title"),
        sortFn: "text",
        cell: (info) => {
          const r = info.row.original;
          return (
            <div className="entry">
              <strong>{r.content.title}</strong>
              {r.content.text && <p className="muted">{r.content.text}</p>}
            </div>
          );
        },
      }),
      col.accessor((r) => r.header.body.labels.map(i18n.label).join(", "), {
        id: "labels",
        header: () => t("table.col.labels"),
        enableSorting: false,
        cell: (info) => (
          <div className="labels">
            {info.row.original.header.body.labels.map((l) => (
              <span key={l} className="badge warn">
                {i18n.label(l)}
              </span>
            ))}
          </div>
        ),
      }),
      col.accessor((r) => r.header.body.signedOffAt, {
        id: "signedOff",
        header: () => t("table.col.signedOff"),
        sortFn: "basic",
        cell: (info) => <time dateTime={info.getValue()}>{i18n.dateTime(info.getValue())}</time>,
      }),
    ],
    [i18n, t],
  );
  const data = useMemo(
    () => (view.cat ? records.filter((r) => r.header.body.category === view.cat) : records),
    [records, view.cat],
  );
  return (
    <section className="card">
      <TableToolbar filter={filter} onFilter={setFilter} />
      <DataTable
        label={t("section.record")}
        data={data}
        columns={columns}
        getRowId={(r) => r.header.body.versionId}
        sorting={sortingFor(view.sort, "signedOff", "title")}
        globalFilter={filter}
        emptyText={records.length === 0 ? t("record.none") : t("table.empty")}
        footer={(shown) => t("table.count", { count: shown, total: records.length })}
      />
    </section>
  );
}
