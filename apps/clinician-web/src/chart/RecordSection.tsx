import type { Chart } from "@glanis/api-contract";
import { isExternalAuthor, type Subject } from "@glanis/domain";
import { useDeferredValue, useMemo, useState } from "react";
import { RecordDetails, ReportedBy } from "../clinical/RecordDetails";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { AmendRecord, isCorrectable } from "./AmendRecord";
import { DataTable, recordColumns } from "./DataTable";
import { HeldResult } from "./ReleaseResult";
import { OutdatedInterpretation, outdatedInterpretations, reviewsByVersion } from "./ResultReviews";
import { currentRecords, inError, superseded } from "./summary";
import { sortingFor, TableToolbar, useTableView } from "./TableToolbar";

type OwnRecord = Chart["records"][number];

const col = recordColumns<OwnRecord>();

/**
 * The organisation's own signed-off entries for this patient. The default view lists only current,
 * valid entries; superseded versions and entries marked in error stay inspectable under history.
 */
export function RecordSection({
  subject,
  records,
  statuses,
  unreleased,
  reviews,
}: {
  subject: Subject;
  records: Chart["records"];
  statuses: Chart["recordStatuses"];
  unreleased: Chart["unreleased"];
  reviews: Chart["resultReviews"];
}) {
  const { session } = useSignedIn();
  const [editing, setEditing] = useState<OwnRecord | null>(null);
  const [history, setHistory] = useState(false);
  const previous = useMemo(() => superseded(records), [records]);
  const errorVersions = useMemo(() => inError(statuses), [statuses]);
  const current = useMemo(() => currentRecords(records, statuses), [records, statuses]);
  const held = useMemo(() => new Map(unreleased.map((h) => [h.versionId, h])), [unreleased]);
  const reviewed = useMemo(() => reviewsByVersion(reviews), [reviews]);
  const outdated = useMemo(
    () => outdatedInterpretations({ records, recordStatuses: statuses, resultReviews: reviews }),
    [records, statuses, reviews],
  );
  const shown = history ? records : current;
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
          const hold = held.get(version);
          return (
            <div className="entry">
              {error && <span className="badge warn">Entered in error</span>}
              {historical && <span className="badge">Previous version</span>}
              <strong>{r.content.title}</strong>
              {r.content.clinicalStatus && <span className="muted"> · {r.content.clinicalStatus}</span>}
              {isExternalAuthor(r.header.body.author) && (
                <ReportedBy author={r.header.body.author} review={reviewed.get(version)} />
              )}
              <OutdatedInterpretation open={outdated.get(version)} />
              <RecordDetails category={r.header.body.category} content={r.content} />
              {r.content.text && <p className="muted">{r.content.text}</p>}
              {r.content.stopReason && <p>{r.content.stopReason}</p>}
              {!historical && hold && (
                <HeldResult
                  subject={subject}
                  recordId={r.header.body.recordId}
                  versionId={version}
                  releaseAt={hold.releaseAt}
                />
              )}
              {!historical && session.clinician.role === "physician" && (
                <button type="button" className="small" disabled={isEditing} onClick={() => setEditing(r)}>
                  {isCorrectable(r.header.body.category) ? "Correct or retract" : "Retract"}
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
        cell: (info) => {
          const time = i18n.dateTime(info.getValue());
          // The clinic only filed an outside report: no clinician signed it off.
          const filed = isExternalAuthor(info.row.original.header.body.author);
          return <time dateTime={info.getValue()}>{filed ? t("record.filed", { time }) : time}</time>;
        },
      }),
    ],
    [i18n, t, previous, errorVersions, session.clinician.role, isEditing, held, reviewed, outdated, subject],
  );
  const data = useMemo(
    () => (view.cat ? shown.filter((r) => r.header.body.category === view.cat) : shown),
    [shown, view.cat],
  );
  return (
    <section className="card">
      {editing && editing.header.body.subject === records[0]?.header.body.subject && (
        <AmendRecord key={editing.header.body.versionId} record={editing} close={() => setEditing(null)} />
      )}
      <TableToolbar filter={filter} onFilter={setFilter} />
      {records.length > current.length && (
        <label className="chip history-toggle" title={t("record.historyHint")}>
          <input type="checkbox" checked={history} onChange={(e) => setHistory(e.target.checked)} />
          {t("record.history")} ({records.length - current.length})
        </label>
      )}
      <DataTable
        label={t("section.record")}
        data={data}
        columns={columns}
        getRowId={(r) => r.header.body.versionId}
        sorting={sortingFor(view.sort, "title")}
        globalFilter={deferredFilter}
        emptyText={records.length === 0 ? t("record.none") : t("table.empty")}
        footer={(count) => t("table.count", { count, total: shown.length })}
      />
    </section>
  );
}
