import type { Chart, ChartRecord, ResultReview } from "@glanis/api-contract";
import type { Subject } from "@glanis/domain";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { call, classify } from "../api/runtime";
import { RecordDetails, ReportedBy } from "../clinical/RecordDetails";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { useRefreshChart } from "../workspace/queries";
import { reachable, StaffPicker } from "./FollowUps";
import { currentRecords } from "./summary";

/** Each version's latest review: a laboratory's withdrawal opens a second one on the same version. */
export const reviewsByVersion = (reviews: readonly ResultReview[]) => new Map(reviews.map((r) => [r.versionId, r]));

/**
 * The signed entries about a report that has since been replaced, withdrawn or retracted. True for those whose report
 * is still to be reviewed.
 */
export function outdatedInterpretations(chart: Pick<Chart, "records" | "recordStatuses" | "resultReviews">) {
  const current = currentRecords(chart.records, chart.recordStatuses);
  const standing = new Set(current.map((r) => r.header.body.versionId));
  const last = new Map(chart.resultReviews.map((r) => [r.recordId, r]));
  return new Map(
    current.flatMap(({ header, content: { interprets } }) => {
      const review = interprets && last.get(interprets.recordId);
      // One signed after the withdrawal is about the withdrawal.
      const withdrawn = review?.reason === "cancelled" && header.body.signedOffAt < review.openedAt;
      return interprets && (!standing.has(interprets.versionId) || withdrawn)
        ? [[header.body.versionId, review?.open ?? false] as const]
        : [];
    }),
  );
}

export function OutdatedInterpretation({ open }: { open: boolean | undefined }) {
  const { t } = useI18n();
  return open === undefined ? null : (
    <span className="badge warn">{t(open ? "review.outdatedOpen" : "review.outdated")}</span>
  );
}

/** Above every section of the chart until a physician has reviewed them: the outside results nobody here has seen. */
export function ResultReviews({ subject, chart }: { subject: Subject; chart: Chart }) {
  const { t } = useI18n();
  const open = chart.resultReviews.filter((r) => r.open);
  if (open.length === 0) return null;
  return (
    <section className="card stack result-reviews" aria-labelledby="result-reviews">
      <h2 id="result-reviews">{t("review.heading", { count: open.length })}</h2>
      {open.map((review) => {
        const record = chart.records.find((r) => r.header.body.versionId === review.versionId);
        // Keyed by review: a click meant for one version never lands on the next.
        return record && <OpenReview key={review.id} subject={subject} chart={chart} review={review} record={record} />;
      })}
    </section>
  );
}

function OpenReview(props: { subject: Subject; chart: Chart; review: ResultReview; record: ChartRecord }) {
  const { subject, chart, review, record } = props;
  const { session } = useSignedIn();
  const { t, dateTime } = useI18n();
  const { author } = record.header.body;
  const earlier = chart.resultReviews.filter((r) => r.recordId === review.recordId && r.reviewed).at(-1)?.reviewed;
  const outdated = outdatedInterpretations(chart);
  const interpretations = chart.records.filter(
    (r) => r.content.interprets?.recordId === review.recordId && outdated.has(r.header.body.versionId),
  );
  return (
    <article className="stack" aria-label={record.content.title}>
      <div>
        <strong>{record.content.title}</strong> <ReviewBadges review={review} />
      </div>
      {"kind" in author && <ReportedBy author={author} review={review} />}
      <RecordDetails category={record.header.body.category} content={record.content} />
      {record.content.text && <p className="muted">{record.content.text}</p>}
      {earlier && <p>{t("review.earlier", { name: earlier.by.displayName, time: dateTime(earlier.at) })}</p>}
      {interpretations.map((r) => (
        <p key={r.header.body.versionId}>{t("review.interpretation", { title: r.content.title })}</p>
      ))}
      {session.clinician.role === "physician" && <Acknowledge subject={subject} chart={chart} review={review} />}
    </article>
  );
}

/** Closes the review and, in the same step, may sign a note to the patient and hand someone a follow-up. */
function Acknowledge({ subject, chart, review }: { subject: Subject; chart: Chart; review: ResultReview }) {
  const { session } = useSignedIn();
  const { t } = useI18n();
  const refresh = useRefreshChart(subject);
  const me = session.clinician.id;
  const [text, setText] = useState("");
  const [contact, setContact] = useState(me);
  const [assigning, setAssigning] = useState(false);
  const [task, setTask] = useState({ ownerId: me, instructions: "", dueOn: "" });
  // Sending the same again after a lost answer changes nothing at the clinic.
  const acknowledge = useMutation({
    mutationFn: () =>
      call((api) =>
        api.reports.acknowledge({
          params: { id: review.id },
          payload: {
            ...(text.trim()
              ? { note: { text: text.trim(), ...(reachable(chart) ? {} : { contactOwnerId: contact }) } }
              : {}),
            ...(assigning ? { followUp: { ...task, instructions: task.instructions.trim() } } : {}),
          },
        }),
      ),
    onSuccess: refresh,
  });
  const held = chart.unreleased.some((u) => u.versionId === review.versionId);
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        acknowledge.mutate();
      }}
    >
      <label>
        {t("review.note")}
        <textarea value={text} rows={3} maxLength={5000} onChange={(e) => setText(e.target.value)} />
      </label>
      {text.trim() && (
        <p className="muted small-text">
          {t(held ? "review.noteHeld" : reachable(chart) ? "review.noteToApp" : "review.noteByStaff")}
        </p>
      )}
      {text.trim() && !reachable(chart) && (
        <StaffPicker label={t("review.contactBy")} value={contact} onChange={setContact} />
      )}
      <label className={assigning ? "chip on" : "chip"}>
        <input type="checkbox" checked={assigning} onChange={(e) => setAssigning(e.target.checked)} />
        {t("review.assign")}
      </label>
      {assigning && (
        <>
          <label>
            {t("review.instructions")}
            <textarea
              value={task.instructions}
              required
              rows={2}
              maxLength={1000}
              onChange={(e) => setTask({ ...task, instructions: e.target.value })}
            />
          </label>
          <StaffPicker
            label={t("review.assignTo")}
            value={task.ownerId}
            onChange={(ownerId) => setTask({ ...task, ownerId })}
          />
          <label>
            {t("review.dueOn")}
            <input
              type="date"
              value={task.dueOn}
              required
              onChange={(e) => setTask({ ...task, dueOn: e.target.value })}
            />
          </label>
        </>
      )}
      <div className="row-actions">
        <button
          type="submit"
          className="primary"
          disabled={acknowledge.isPending || (assigning && !task.instructions.trim())}
        >
          {acknowledge.isPending ? t("review.acknowledging") : t("review.acknowledge")}
        </button>
        {acknowledge.error && <span role="alert">{classify(acknowledge.error).message}</span>}
      </div>
    </form>
  );
}

/** Why a result waits, by when and for whom. Urgent work includes a normal value that replaces a critical one. */
export function ReviewBadges({ review }: { review: ResultReview }) {
  const { t, dateTime } = useI18n();
  return (
    <>
      {review.reason !== "reported" && <span className="badge warn">{t(`review.reason.${review.reason}`)}</span>}{" "}
      {review.dueAt && (
        <span className="badge urgent">
          {t(Date.parse(review.dueAt) <= Date.now() ? "review.overdue" : "review.dueBy", {
            time: dateTime(review.dueAt),
          })}
        </span>
      )}{" "}
      <span className="muted small-text">
        {review.physician ? t("review.for", { name: review.physician.displayName }) : t("review.forAnyone")}
      </span>
    </>
  );
}
