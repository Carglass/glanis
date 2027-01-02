import type { Chart, ResultHold, ResultHoldTarget } from "@glanis/api-contract";
import type { Subject } from "@glanis/domain";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { call, classify } from "../api/runtime";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { useRefreshChart } from "../workspace/queries";
import { currentRecords } from "./summary";

interface HoldOption {
  readonly target: ResultHoldTarget;
  readonly label: string;
}

const keyOf = (target: ResultHoldTarget) =>
  target.kind === "order" ? target.orderId : target.kind === "result" ? target.recordId : target.kind;

/**
 * What a physician keeps from this patient, and why. Laboratory results otherwise reach the patient as soon as the
 * clinic files or signs them, reviewed or not.
 */
export function ResultHolds({ subject, chart }: { subject: Subject; chart: Chart }) {
  const { t } = useI18n();
  const records = currentRecords(chart.records, chart.recordStatuses);
  const options: HoldOption[] = [
    { target: { kind: "patient" }, label: t("hold.patient") },
    ...records.flatMap(({ content: { order, title } }) =>
      order?.id ? [{ target: { kind: "order", orderId: order.id }, label: t("hold.order", { title }) } as const] : [],
    ),
    ...records
      .filter((r) => r.header.body.category === "results")
      .map(({ header: { body }, content: { title } }) => ({
        target: { kind: "result", recordId: body.recordId } as const,
        label: t("hold.result", { title }),
      })),
  ];
  const labels = new Map(options.map((o) => [keyOf(o.target), o.label]));
  const held = new Set(chart.resultHolds.map((h) => keyOf(h.target)));
  return (
    <div className="stack">
      {chart.resultHolds.map((hold) => (
        <Hold
          key={hold.id}
          subject={subject}
          hold={hold}
          // An order of a visit that is not signed yet is not on the chart.
          label={labels.get(keyOf(hold.target)) ?? t("hold.otherOrder")}
        />
      ))}
      <HoldResults subject={subject} options={options.filter((o) => !held.has(keyOf(o.target)))} />
    </div>
  );
}

function Hold({ subject, hold, label }: { subject: Subject; hold: ResultHold; label: string }) {
  const { session } = useSignedIn();
  const { t, dateTime } = useI18n();
  const refresh = useRefreshChart(subject);
  const lift = useMutation({
    mutationFn: () => call((api) => api.encounters.liftResultHold({ params: { id: hold.id } })),
    onSuccess: refresh,
  });
  return (
    <div className="notice">
      <strong>{t("hold.heading", { target: label })}</strong>
      <p>{t("hold.reason", { reason: hold.reason })}</p>
      <p className="muted small-text">
        {t("hold.setBy", { name: hold.setBy.displayName, time: dateTime(hold.setAt) })}
      </p>
      {session.clinician.role === "physician" && (
        <button type="button" className="small" disabled={lift.isPending} onClick={() => lift.mutate()}>
          {t("hold.lift")}
        </button>
      )}
      {lift.error && <p role="alert">{classify(lift.error).message}</p>}
    </div>
  );
}

/** A physician's form to hold one of these from the patient. The reason is required. */
export function HoldResults({
  subject,
  options,
  name,
}: {
  subject: Subject;
  options: readonly HoldOption[];
  /** Tells the button from others on the page. */
  name?: string;
}) {
  const { session } = useSignedIn();
  const { t } = useI18n();
  const refresh = useRefreshChart(subject);
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const [reason, setReason] = useState("");
  const chosen = options.find((o) => keyOf(o.target) === key) ?? (options.length === 1 ? options[0] : undefined);
  const hold = useMutation({
    mutationFn: (target: ResultHoldTarget) =>
      call((api) => api.encounters.holdResults({ params: { subject }, payload: { target, reason: reason.trim() } })),
    onSuccess: async () => {
      setOpen(false);
      setKey("");
      setReason("");
      await refresh();
    },
  });
  if (session.clinician.role !== "physician" || options.length === 0) return null;
  if (!open)
    return (
      <button type="button" className="small" aria-label={name} onClick={() => setOpen(true)}>
        {t("hold.start")}
      </button>
    );
  return (
    <form
      className="stack"
      aria-label={name ?? t("hold.start")}
      onSubmit={(e) => {
        e.preventDefault();
        if (chosen) hold.mutate(chosen.target);
      }}
    >
      <p className="small-text">{t("hold.explain")}</p>
      {options.length > 1 && (
        <label>
          {t("hold.what")}
          <select value={key} required onChange={(e) => setKey(e.target.value)}>
            <option value="">{t("hold.choose")}</option>
            {options.map((o) => (
              <option key={keyOf(o.target)} value={keyOf(o.target)}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        {t("hold.why")}
        <textarea value={reason} required maxLength={1000} onChange={(e) => setReason(e.target.value)} />
      </label>
      <div className="row-actions">
        <button type="button" onClick={() => setOpen(false)}>
          {t("hold.cancel")}
        </button>
        <button type="submit" disabled={!chosen || !reason.trim() || hold.isPending}>
          {t("hold.save")}
        </button>
      </div>
      {hold.error && <p role="alert">{classify(hold.error).message}</p>}
    </form>
  );
}
