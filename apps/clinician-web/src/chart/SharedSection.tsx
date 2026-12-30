import type { Chart, ReceivedSummary } from "@glanis/api-contract";
import { type CategoryId, isExternalAuthor, type Subject, type VersionId } from "@glanis/domain";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useDeferredValue, useMemo, useState, useSyncExternalStore } from "react";
import { call, classify } from "../api/runtime";
import { RecordDetails, ReportedBy } from "../clinical/RecordDetails";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { chartKey } from "../workspace/queries";
import { OPENED_TTL_MS } from "../workspace/store";
import { DataTable, recordColumns } from "./DataTable";
import { sortingFor, TableToolbar, useTableView } from "./TableToolbar";

const col = recordColumns<ReceivedSummary>();

/** Records the patient shared from other organisations, and the grants that allow it. */
export function SharedSection({ subject, chart }: { subject: Subject; chart: Chart }) {
  const i18n = useI18n();
  const { t } = i18n;
  const view = useTableView();
  const [filter, setFilter] = useState("");
  const deferredFilter = useDeferredValue(filter);
  const columns = useMemo(
    () => [
      col.accessor((r) => i18n.category(r.category), {
        id: "category",
        header: () => t("table.col.category"),
        sortFn: "text",
        cell: (info) => <span className="cat">{info.getValue()}</span>,
      }),
      col.display({
        id: "content",
        header: () => t("table.col.content"),
        cell: (info) => (
          <ReceivedContent
            subject={subject}
            versionId={info.row.original.versionId}
            category={info.row.original.category}
          />
        ),
      }),
      col.accessor((r) => r.sourceOrganization.name, {
        id: "source",
        header: () => t("table.col.source"),
        sortFn: "text",
      }),
      col.accessor((r) => r.signedOffAt, {
        id: "signedOff",
        header: () => t("table.col.signedOff"),
        sortFn: "basic",
        cell: (info) => <time dateTime={info.getValue()}>{i18n.dateTime(info.getValue())}</time>,
      }),
    ],
    [i18n, t, subject],
  );
  const data = useMemo(
    () => (view.cat ? chart.received.filter((r) => r.category === view.cat) : chart.received),
    [chart.received, view.cat],
  );
  return (
    <div className="stack-lg">
      <section className="card">
        <h2>{t("received.heading")}</h2>
        <p className="notice">{t("received.notice")}</p>
        <TableToolbar filter={filter} onFilter={setFilter} titleLabel="table.col.source" />
        <DataTable
          label={t("received.heading")}
          data={data}
          columns={columns}
          getRowId={(r) => r.versionId}
          sorting={sortingFor(view.sort, "source")}
          globalFilter={deferredFilter}
          emptyText={chart.received.length === 0 ? t("received.none") : t("table.empty")}
          footer={(shown) => t("table.count", { count: shown, total: chart.received.length })}
        />
      </section>
      <Grants grants={chart.grants} />
    </div>
  );
}

/**
 * One received record's content. Listing is not access: the content is fetched only
 * when opened, each opening is an audited read re-authorised against the current grants, and the
 * result is held in the workspace's expiring store, never in the query or mutation cache. It is
 * wiped when it expires (checked against the wall clock, also on focus and visibility), when the
 * chart closes or switches patient, and when the workspace locks or signs out.
 */
export function ReceivedContent({
  subject,
  versionId,
  category,
}: {
  subject: Subject;
  versionId: VersionId;
  category: CategoryId;
}) {
  const { t, time } = useI18n();
  const { workspace } = useSignedIn();
  const qc = useQueryClient();
  const key = `${subject}/${versionId}`;
  useSyncExternalStore(workspace.opened.subscribe, workspace.opened.snapshot);
  const received = workspace.opened.get(key);
  const expiresAt = workspace.opened.expiresAt(key);
  const open = useMutation({
    mutationFn: async (): Promise<void> => {
      const current = workspace.openGuard(subject);
      const opened = await call((api) => api.clinician.openReceived({ params: { versionId } }));
      // Switched patient, locked or signed out meanwhile: the content is not kept.
      if (current()) {
        const { header, content } = opened.version;
        workspace.opened.set(key, { content, author: header.body.author }, OPENED_TTL_MS);
      }
    },
    // An open may find the grant revoked or expired: show the chart's current state.
    onSettled: () => qc.invalidateQueries({ queryKey: chartKey(subject) }),
  });

  if (received) {
    const { content, author } = received;
    return (
      <div className="entry opened">
        <strong>{content.title}</strong>
        {isExternalAuthor(author) && <ReportedBy author={author} />}
        <RecordDetails category={category} content={content} />
        {content.text && <p className="muted">{content.text}</p>}
        {content.stopReason && <p>{content.stopReason}</p>}
        <span className="muted small-text">
          {expiresAt !== undefined && t("received.expires", { time: time(expiresAt) })} ·{" "}
          <button type="button" className="link" onClick={() => workspace.opened.delete(key)}>
            {t("received.hide")}
          </button>
        </span>
      </div>
    );
  }
  return (
    <div className="entry">
      <span className="muted">{t("received.notOpened")}</span>{" "}
      <button type="button" className="small" onClick={() => open.mutate()} disabled={open.isPending}>
        {open.isPending ? t("received.opening") : t("received.open")}
      </button>
      {open.error && <span className="error small-text"> {classify(open.error).message}</span>}
    </div>
  );
}

function Grants({ grants }: { grants: Chart["grants"] }) {
  const { t, dateTime, date, category } = useI18n();
  return (
    <section className="card">
      <h2>{t("grants.heading")}</h2>
      {grants.length === 0 && <p className="muted">{t("grants.none")}</p>}
      <ul className="rows">
        {grants.map((g) => (
          <li key={g.id}>
            <div>
              <span className={g.status === "active" ? "badge ok" : "badge"}>
                {g.status === "active" ? t("grants.active") : t("grants.status", { status: g.status })}
              </span>{" "}
              {g.categories.map(category).join(", ")}
              {g.clinicianId && <small className="muted"> · {t("grants.namedOnly")}</small>}
              <div className="muted small-text">
                {g.status === "active"
                  ? t("grants.expires", { date: dateTime(g.expiresAt) })
                  : t("grants.issued", { date: date(g.issuedAt.slice(0, 10)) })}{" "}
                ·{" "}
                {g.deliveredCount > 0 && g.lastDeliveryAt
                  ? t("grants.delivered", { count: g.deliveredCount, date: dateTime(g.lastDeliveryAt) })
                  : t("grants.awaiting")}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
