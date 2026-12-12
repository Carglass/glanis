import type { RecordVersion } from "@glanis/domain";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { call, classify } from "../api/runtime";
import { useRefreshChart } from "../workspace/queries";

type Action = "correct" | "entered-in-error" | "retracted-wrong-patient";

export function AmendRecord({ record }: { record: RecordVersion }) {
  const h = record.header.body;
  const refresh = useRefreshChart(h.subject);
  const [open, setOpen] = useState(false);
  const [action, setAction] = useState<Action>("correct");
  const [title, setTitle] = useState(record.content.title);
  const [text, setText] = useState(record.content.text ?? "");
  const [stopReason, setStopReason] = useState(record.content.stopReason ?? "");
  const stopped = h.category === "medications" && record.content.clinicalStatus === "inactive";
  const [reason, setReason] = useState("");
  const save = useMutation({
    mutationFn: async () => {
      const params = { recordId: h.recordId };
      if (action === "correct") {
        const content = { ...record.content, title, text };
        if (stopped) {
          if (stopReason.trim()) content.stopReason = stopReason.trim();
          else delete content.stopReason;
        }
        await call((api) =>
          api.encounters.correctRecord({
            params,
            payload: {
              expectedVersionId: h.versionId,
              content,
              labels: h.labels,
              reason,
            },
          }),
        );
      } else {
        await call((api) =>
          api.encounters.retractRecord({ params, payload: { status: action, versionId: h.versionId, reason } }),
        );
      }
    },
    onSuccess: async () => {
      setOpen(false);
      await refresh();
    },
  });
  const correctable = ["conditions", "medications", "allergies"].includes(h.category);
  if (!open)
    return (
      <button
        className="small"
        type="button"
        onClick={() => {
          setAction(correctable ? "correct" : "entered-in-error");
          setOpen(true);
        }}
      >
        {correctable ? "Correct or retract" : "Retract"}
      </button>
    );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <fieldset className="stack bare" disabled={save.isPending}>
        <label>
          Amendment
          <select value={action} onChange={(e) => setAction(e.target.value as Action)}>
            {correctable && <option value="correct">Sign a corrected version</option>}
            <option value="entered-in-error">Entered in error</option>
            <option value="retracted-wrong-patient">Wrong patient · retract all versions</option>
          </select>
        </label>
        {action === "correct" && (
          <>
            <label>
              Title
              <input value={title} required onChange={(e) => setTitle(e.target.value)} />
            </label>
            <label>
              Details
              <textarea value={text} onChange={(e) => setText(e.target.value)} />
            </label>
            {stopped && (
              <label>
                Medication stop reason
                <textarea value={stopReason} maxLength={5000} onChange={(e) => setStopReason(e.target.value)} />
              </label>
            )}
          </>
        )}
        <label>
          Reason
          <textarea value={reason} required maxLength={1000} onChange={(e) => setReason(e.target.value)} />
        </label>
        <div className="row-actions">
          <button type="button" onClick={() => setOpen(false)}>
            Cancel
          </button>
          <button type="submit" disabled={!reason.trim()}>
            {action === "correct" ? "Sign correction" : "Confirm retraction"}
          </button>
        </div>
        {save.error && <p role="alert">{classify(save.error).message}</p>}
      </fieldset>
    </form>
  );
}
