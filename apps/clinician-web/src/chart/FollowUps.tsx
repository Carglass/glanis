import type { Chart, ContactAttemptInput, FollowUp, FollowUpItem } from "@glanis/api-contract";
import type { ClinicianId, Subject } from "@glanis/domain";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { call, classify } from "../api/runtime";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { useCareTeam, useRefreshChart } from "../workspace/queries";

/** Whether a signed note reaches the patient's app. */
export const reachable = ({ patient }: Pick<Chart, "patient">) => patient.linked && patient.deviceRevokedAt === null;

/** A day in the clinic ends at midnight here, as in the date pickers. */
export const isPast = (date: string) => date < new Date().toLocaleDateString("sv");

/** The active nurses and physicians, to hand work to. */
export function StaffPicker(props: { label: string; value: ClinicianId; onChange: (id: ClinicianId) => void }) {
  const { session } = useSignedIn();
  const { data } = useCareTeam();
  const { id, displayName } = session.clinician;
  const staff = data?.staff ?? [{ clinicianId: id, displayName }];
  return (
    <label>
      {props.label}
      <select value={props.value} onChange={(e) => props.onChange(e.target.value as ClinicianId)}>
        {staff.map((s) => (
          <option key={s.clinicianId} value={s.clinicianId}>
            {s.displayName}
          </option>
        ))}
      </select>
    </label>
  );
}

/** What kind of follow-up it is, by when and for whom. */
export function FollowUpBadges({ followUp: f }: { followUp: Pick<FollowUpItem, "kind" | "dueOn" | "owner"> }) {
  const { t, date } = useI18n();
  return (
    <>
      <span className={f.kind === "outdated-note" ? "badge warn" : "badge"}>{t(`followUp.kind.${f.kind}`)}</span>{" "}
      {f.dueOn && (
        <span className={isPast(f.dueOn) ? "badge urgent" : "badge"}>
          {t(isPast(f.dueOn) ? "followUp.overdue" : "followUp.due", { date: date(f.dueOn) })}
        </span>
      )}{" "}
      <span className="muted small-text">
        {f.owner ? t("review.for", { name: f.owner.displayName }) : t("followUp.forAnyone")}
      </span>
    </>
  );
}

/** On the chart until they are done: what the clinic still has to do about this patient's results. */
export function FollowUps({ subject, chart }: { subject: Subject; chart: Chart }) {
  const { t, dateTime } = useI18n();
  const open = chart.followUps.filter((f) => f.closed === null);
  const closed = chart.followUps.filter((f) => f.closed !== null);
  if (chart.followUps.length === 0) return null;
  return (
    <section className="card stack follow-ups" aria-labelledby="follow-ups">
      <h2 id="follow-ups">{t("followUp.heading", { count: open.length })}</h2>
      {open.map((f) => (
        <OpenFollowUp key={f.id} subject={subject} chart={chart} followUp={f} />
      ))}
      {closed.length > 0 && (
        <details>
          <summary>{t("followUp.closed", { count: closed.length })}</summary>
          {closed.map((f) => (
            <article key={f.id} className="stack">
              <Facts chart={chart} followUp={f} />
              <p className="muted small-text">
                {f.closed?.by
                  ? t("followUp.closedBy", { name: f.closed.by.displayName, time: dateTime(f.closed.at) })
                  : t("followUp.superseded", { time: dateTime(f.closed?.at ?? f.openedAt) })}
              </p>
              {f.closed?.note && <p>{f.closed.note}</p>}
            </article>
          ))}
        </details>
      )}
    </section>
  );
}

function Facts({ chart, followUp: f }: { chart: Chart; followUp: FollowUp }) {
  const { t, dateTime } = useI18n();
  const last = (recordId: string | null) => chart.records.filter((r) => r.header.body.recordId === recordId).at(-1);
  const note = last(f.noteRecordId)?.content.text;
  return (
    <>
      <div>
        <strong>{last(f.recordId)?.content.title}</strong> <FollowUpBadges followUp={f} />
      </div>
      {f.instructions && <p>{f.instructions}</p>}
      {note && <p>{t("followUp.note", { text: note })}</p>}
      {f.attempts.map((a) => (
        <p key={a.id} className="muted small-text">
          {t(`followUp.method.${a.method}`)} · {t(`followUp.outcome.${a.outcome}`)} · {a.by.displayName},{" "}
          {dateTime(a.at)}
          {a.note && ` · ${a.note}`}
        </p>
      ))}
    </>
  );
}

function OpenFollowUp({ subject, chart, followUp: f }: { subject: Subject; chart: Chart; followUp: FollowUp }) {
  const { session } = useSignedIn();
  const { t } = useI18n();
  const refresh = useRefreshChart(subject);
  const [note, setNote] = useState("");
  const close = useMutation({
    mutationFn: () =>
      call((api) => api.reports.closeFollowUp({ params: { id: f.id }, payload: { note: note.trim() } })),
    onSuccess: refresh,
  });
  const held = f.kind === "contact" && chart.unreleased.some((u) => u.recordId === f.noteRecordId);
  return (
    <article className="stack">
      <Facts chart={chart} followUp={f} />
      {f.kind === "outdated-note" && <p>{t("followUp.outdated")}</p>}
      {held ? (
        <p className="notice">{t("followUp.held")}</p>
      ) : (
        f.kind === "contact" && <ContactForm subject={subject} followUp={f} />
      )}
      {(f.kind !== "outdated-note" || session.clinician.role === "physician") && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            close.mutate();
          }}
        >
          <label>
            {t(f.kind === "contact" ? "followUp.closeWithoutContact" : "followUp.done")}
            <input value={note} required maxLength={1000} onChange={(e) => setNote(e.target.value)} />
          </label>
          <div className="row-actions">
            <button type="submit" className="small" disabled={!note.trim() || close.isPending}>
              {t("followUp.close")}
            </button>
            {close.error && <span role="alert">{classify(close.error).message}</span>}
          </div>
        </form>
      )}
    </article>
  );
}

const METHODS = ["phone", "in-person", "letter", "other"] as const;
const OUTCOMES = ["reached", "message-left", "no-answer"] as const;

function ContactForm({ subject, followUp }: { subject: Subject; followUp: FollowUp }) {
  const { t } = useI18n();
  const refresh = useRefreshChart(subject);
  const blank = (): ContactAttemptInput => ({
    submissionId: crypto.randomUUID(),
    method: "phone",
    outcome: "no-answer",
  });
  const [attempt, setAttempt] = useState(blank);
  const [remark, setRemark] = useState("");
  const record = useMutation({
    mutationFn: () =>
      call((api) =>
        api.reports.recordContact({
          params: { id: followUp.id },
          payload: { ...attempt, ...(remark.trim() ? { note: remark.trim() } : {}) },
        }),
      ),
    onSuccess: async () => {
      setRemark("");
      setAttempt(blank());
      await refresh();
    },
  });
  // Only what was sent keeps its id: a changed attempt is another one.
  const edit = (change: Partial<ContactAttemptInput>) =>
    setAttempt((a) => ({ ...a, ...change, submissionId: crypto.randomUUID() }));
  return (
    <form
      className="stack"
      aria-label={t("followUp.record")}
      onSubmit={(e) => {
        e.preventDefault();
        record.mutate();
      }}
    >
      <label>
        {t("followUp.method")}
        <select
          value={attempt.method}
          disabled={record.isPending}
          onChange={(e) => edit({ method: e.target.value as ContactAttemptInput["method"] })}
        >
          {METHODS.map((m) => (
            <option key={m} value={m}>
              {t(`followUp.method.${m}`)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t("followUp.outcome")}
        <select
          value={attempt.outcome}
          disabled={record.isPending}
          onChange={(e) => edit({ outcome: e.target.value as ContactAttemptInput["outcome"] })}
        >
          {OUTCOMES.map((o) => (
            <option key={o} value={o}>
              {t(`followUp.outcome.${o}`)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t("followUp.remark")}
        <input
          value={remark}
          maxLength={1000}
          disabled={record.isPending}
          onChange={(e) => {
            setRemark(e.target.value);
            edit({});
          }}
        />
      </label>
      <div className="row-actions">
        <button type="submit" className="small primary" disabled={record.isPending}>
          {t("followUp.record")}
        </button>
        {record.error && <span role="alert">{classify(record.error).message}</span>}
      </div>
    </form>
  );
}
