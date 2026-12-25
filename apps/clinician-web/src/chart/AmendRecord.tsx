import type { ChartRecord } from "@glanis/api-contract";
import type { ClinicianLabel, RecordContent } from "@glanis/domain";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { call, classify } from "../api/runtime";
import { LabelSuggestions } from "../clinical/ItemLabels";
import { hasStructuredEditor, type Structured, StructuredEditor } from "../clinical/StructuredEditor";
import { useRefreshChart } from "../workspace/queries";
import { LabelPicker } from "./NotesSection";

type Action = "correct" | "entered-in-error" | "retracted-wrong-patient";

export function AmendRecord({ record, close }: { record: ChartRecord; close: () => void }) {
  const qc = useQueryClient();
  const h = record.header.body;
  const refresh = useRefreshChart(h.subject);
  const correctable = ["conditions", "medications", "allergies"].includes(h.category);
  const [action, setAction] = useState<Action>(correctable ? "correct" : "entered-in-error");
  const [title, setTitle] = useState(record.content.title);
  const [text, setText] = useState(record.content.text ?? "");
  const [structured, setStructured] = useState<Structured>(() => {
    const { title: _t, text: _x, stopReason: _s, ...rest } = record.content;
    return rest;
  });
  const [labels, setLabels] = useState<ClinicianLabel[]>([...h.labels]);
  const addedLabels = labels.filter((l) => !h.labels.includes(l));
  const [stopReason, setStopReason] = useState(record.content.stopReason ?? "");
  const stopped =
    h.category === "medications" && (structured.clinicalStatus ?? record.content.clinicalStatus) === "inactive";
  const [reason, setReason] = useState("");
  const save = useMutation({
    mutationFn: async () => {
      const params = { recordId: h.recordId };
      if (action === "correct") {
        const content: RecordContent = {
          ...structured,
          title,
          ...(text ? { text } : {}),
          ...(stopped && stopReason.trim() ? { stopReason: stopReason.trim() } : {}),
        };
        await call((api) =>
          api.encounters.correctRecord({
            params,
            payload: {
              expectedVersionId: h.versionId,
              content,
              labels,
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
      close();
      // A misfiled chart entry may have supplied smart text to other visits.
      if (action === "retracted-wrong-patient") qc.removeQueries({ queryKey: ["encounter"] });
      else if (record.content.encounterId) qc.removeQueries({ queryKey: ["encounter", record.content.encounterId] });
      void qc.invalidateQueries({ queryKey: ["encounters", "patient", h.subject] });
      void qc.invalidateQueries({ queryKey: ["clinical-summary", h.subject] });
      await refresh();
    },
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <h3>Amend {record.content.title}</h3>
      <fieldset className="stack bare" disabled={save.isPending}>
        <label>
          Amendment
          <select value={action} onChange={(e) => setAction(e.target.value as Action)}>
            {correctable && <option value="correct">Sign a corrected version</option>}
            <option value="entered-in-error">Entered in error</option>
            <option value="retracted-wrong-patient">Wrong patient · retract all versions</option>
          </select>
        </label>
        {action === "retracted-wrong-patient" && h.category === "encounters" && record.content.encounterId && (
          <p className="notice">
            Retracting the original visit note hides every record created or updated during the visit, including earlier
            versions and addenda. Review any pre-existing records that need re-entry.
          </p>
        )}
        {action === "retracted-wrong-patient" && (
          <p className="notice">
            This also hides notes and addenda that reference the misfiled records. Independent results from other visits
            remain available.
          </p>
        )}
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
            {hasStructuredEditor(h.category) && (
              <StructuredEditor
                category={h.category}
                value={structured}
                title={title}
                onChange={(next, picked) => {
                  setStructured(next);
                  if (picked) setTitle(picked);
                }}
              />
            )}
            <LabelPicker
              legend="Sensitivity labels for the corrected version"
              value={labels}
              // Existing labels stay: a correction may add protection, never remove it.
              onChange={(next) => setLabels([...new Set([...h.labels, ...next])])}
            />
            <LabelSuggestions
              codings={[structured.code]}
              value={labels}
              onApply={(l) => setLabels([...new Set([...labels, l])].sort())}
            />
            {addedLabels.length > 0 && (
              <p className="notice" role="status">
                Labels added now protect future sharing only. Copies already shared are not recalled.
              </p>
            )}
          </>
        )}
        <label>
          Reason
          <textarea value={reason} required maxLength={1000} onChange={(e) => setReason(e.target.value)} />
        </label>
        <div className="row-actions">
          <button type="button" onClick={close}>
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
