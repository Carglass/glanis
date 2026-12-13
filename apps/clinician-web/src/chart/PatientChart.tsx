import type { Chart } from "@glanis/api-contract";
import type { Subject } from "@glanis/domain";
import { getRouteApi } from "@tanstack/react-router";
import { Tabs } from "radix-ui";
import { classify } from "../api/runtime";
import { useI18n } from "../i18n/context";
import { SECTION_LABELS, SECTIONS, type Section } from "../search";
import { useSignedIn } from "../session/session";
import { useChart, useRefreshChart } from "../workspace/queries";
import { AccessSection } from "./AccessSection";
import { NotesSection } from "./NotesSection";
import { PatientVisits } from "./PatientVisits";
import { RecordSection } from "./RecordSection";
import { SharedSection } from "./SharedSection";
import { SummarySection } from "./SummarySection";
import { currentRecords } from "./summary";

const route = getRouteApi("/patients/$subject");

export function PatientChart({ subject }: { subject: Subject }) {
  const { t } = useI18n();
  const chart = useChart(subject);
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const section = search.section ?? "summary";
  if (chart.isPending) return <div className="empty">{t("chart.loading")}</div>;
  // A failed refresh keeps the chart on screen; only a chart that never loaded shows the error.
  if (chart.error && !chart.data) {
    const failure = classify(chart.error);
    return <div className="empty error">{failure.kind === "not-found" ? t("error.notFound") : failure.message}</div>;
  }
  const c = chart.data;
  return (
    <div className="chart">
      <IdentityBanner subject={subject} chart={c} fetching={chart.isFetching} />
      <Tabs.Root
        value={section}
        onValueChange={(value) =>
          void navigate({ search: (prev) => ({ ...prev, section: value as Section }), replace: true })
        }
        activationMode="manual"
      >
        <Tabs.List className="sections" aria-label={t("chart.sections")}>
          {SECTIONS.map((s) => (
            <Tabs.Trigger key={s} value={s} className="section-tab">
              {t(SECTION_LABELS[s])}
              <SectionCount section={s} chart={c} />
            </Tabs.Trigger>
          ))}
        </Tabs.List>
        <Tabs.Content value="summary" className="section">
          <SummarySection subject={subject} chart={c} />
        </Tabs.Content>
        <Tabs.Content value="record" className="section">
          <RecordSection subject={subject} records={c.records} statuses={c.recordStatuses} holds={c.resultHolds} />
        </Tabs.Content>
        <Tabs.Content value="visits" className="section">
          <PatientVisits subject={subject} />
        </Tabs.Content>
        <Tabs.Content value="notes" className="section">
          <NotesSection subject={subject} drafts={c.drafts} />
        </Tabs.Content>
        <Tabs.Content value="shared" className="section">
          <SharedSection subject={subject} chart={c} />
        </Tabs.Content>
        <Tabs.Content value="access" className="section">
          <AccessSection subject={subject} chart={c} />
        </Tabs.Content>
      </Tabs.Root>
    </div>
  );
}

function SectionCount({ section, chart }: { section: Section; chart: Chart }) {
  if (section === "visits" || section === "summary") return null;
  const count =
    section === "record"
      ? currentRecords(chart.records, chart.recordStatuses).length
      : section === "notes"
        ? chart.drafts.length
        : section === "shared"
          ? chart.received.length
          : chart.requests.filter((r) => r.status === "pending").length;
  return count > 0 ? <span className="count">{count}</span> : null;
}

/**
 * Always visible above the chart, whatever the section or scroll position: whose chart this is
 * (name, birth date, subject), whether their app is linked, and which organisation holds it.
 */
function IdentityBanner({ subject, chart, fetching }: { subject: Subject; chart: Chart; fetching: boolean }) {
  const { t, date, dateTime } = useI18n();
  const { session } = useSignedIn();
  const refresh = useRefreshChart(subject);
  const p = chart.patient;
  const link = !p.linked
    ? { className: "badge off", text: t("banner.notLinked") }
    : p.deviceRevokedAt
      ? { className: "badge warn", text: `${t("banner.revoked")} · ${dateTime(p.deviceRevokedAt)}` }
      : { className: "badge ok", text: t("banner.linked") };
  return (
    <section className="identity-banner" aria-labelledby="identity-name">
      <div className="identity-main">
        <h1 id="identity-name">{p.displayName}</h1>
        <span className="muted">{t("banner.born", { date: date(p.birthDate) })}</span>
      </div>
      <dl className="identity-facts">
        <div>
          <dt>{t("banner.subject")}</dt>
          <dd>
            <code title={subject}>{subject}</code>
          </dd>
        </div>
        <div>
          <dt>{t("banner.custodian")}</dt>
          <dd>{session.clinician.organization.name}</dd>
        </div>
      </dl>
      <span className={link.className}>{link.text}</span>
      <button type="button" className="small" onClick={() => void refresh()} disabled={fetching}>
        {fetching ? t("banner.refreshing") : t("banner.refresh")}
      </button>
    </section>
  );
}
