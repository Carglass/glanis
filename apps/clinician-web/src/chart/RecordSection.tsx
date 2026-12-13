import type { Chart } from "@glanis/api-contract";
import { useDeferredValue, useMemo, useState } from "react";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { AmendRecord } from "./AmendRecord";
import { DataTable, recordColumns } from "./DataTable";
import { sortingFor, TableToolbar, useTableView } from "./TableToolbar";

type OwnRecord = Chart["records"][number];

const col = recordColumns<OwnRecord>();

/** The organisation's own signed-off entries for this patient. */
export function RecordSection({ records, statuses }: { records: Chart["records"]; statuses: Chart["recordStatuses"] }) {
  const { session } = useSignedIn();
  const [editing, setEditing] = useState<OwnRecord | null>(null);
  const previous = useMemo(() => new Set(records.map((r) => r.header.body.previousVersionId)), [records]);
  const errorVersions = useMemo(
    () => new Set(statuses.filter((s) => s.status === "entered-in-error").map((s) => s.versionId)),
    [statuses],
  );
  const i18n = useI18n();
  const { t } = i18n;
  const view = useTableView();
  const [filter, setFilter] = useState("");
  const deferredFilter = useDeferredValue(filter);
  const isEditing = editing !== null;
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
          const version = r.header.body.versionId;
          const error = errorVersions.has(version);
          const historical = previous.has(version);
          return (
            <div className="entry">
              {error && <span className="badge warn">Entered in error</span>}
              {historical && <span className="badge off">Previous version</span>}
              <strong>{r.content.title}</strong>
              {r.content.clinicalStatus && <span className="muted"> · {r.content.clinicalStatus}</span>}
              {r.content.text && <p className="muted">{r.content.text}</p>}
              {r.content.stopReason && <p>{r.content.stopReason}</p>}
              {!historical && session.clinician.role === "physician" && (
                <button type="button" className="small" disabled={isEditing} onClick={() => setEditing(r)}>
                  {["conditions", "medications", "allergies"].includes(r.header.body.category)
                    ? "Correct or retract"
                    : "Retract"}
                </button>
              )}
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
    [i18n, t, previous, errorVersions, session.clinician.role, isEditing],
  );
  const data = useMemo(
    () => (view.cat ? records.filter((r) => r.header.body.category === view.cat) : records),
    [records, view.cat],
  );
  return (
    <section className="card">
      {editing && editing.header.body.subject === records[0]?.header.body.subject && (
        <AmendRecord key={editing.header.body.versionId} record={editing} close={() => setEditing(null)} />
      )}
      <TableToolbar filter={filter} onFilter={setFilter} />
      <DataTable
        label={t("section.record")}
        data={data}
        columns={columns}
        getRowId={(r) => r.header.body.versionId}
        sorting={sortingFor(view.sort, "signedOff", "title")}
        globalFilter={deferredFilter}
        emptyText={records.length === 0 ? t("record.none") : t("table.empty")}
        footer={(shown) => t("table.count", { count: shown, total: records.length })}
      />
    </section>
  );
}
