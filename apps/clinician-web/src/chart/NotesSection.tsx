import type { Chart, Draft } from "@glanis/api-contract";
import { CATEGORY_IDS, type CategoryId, CLINICIAN_LABELS, type ClinicianLabel, type Subject } from "@glanis/domain";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, useSyncExternalStore } from "react";
import { call, classify } from "../api/runtime";
import type { DraftAutosaver, DraftState } from "../drafts/autosaver";
import { useI18n } from "../i18n/context";
import { useSignedIn } from "../session/session";
import { chartKey, patientsKey } from "../workspace/queries";

export function LabelPicker(props: {
  value: readonly ClinicianLabel[];
  onChange: (v: ClinicianLabel[]) => void;
  legend: string;
}) {
  const { label } = useI18n();
  return (
    <fieldset className="chips">
      <legend>{props.legend}</legend>
      {CLINICIAN_LABELS.map((l) => (
        <label key={l} className={props.value.includes(l) ? "chip on" : "chip"}>
          <input
            type="checkbox"
            checked={props.value.includes(l)}
            onChange={(e) =>
              props.onChange(e.target.checked ? [...props.value, l] : props.value.filter((x) => x !== l))
            }
          />
          {label(l)}
        </label>
      ))}
    </fieldset>
  );
}

/**
 * The patient's note in progress. It autosaves to the node's `drafts` table (debounced, one save
 * in flight); during an outage the edits stay in this tab's memory only and saving is retried. Each
 * open chart keeps its own draft, so switching tabs never mixes notes. Sign-off always goes to the
 * server, after the draft is saved.
 */
export function NotesSection({ subject, drafts }: { subject: Subject; drafts: Chart["drafts"] }) {
  const { t, category, label } = useI18n();
  const { workspace } = useSignedIn();
  const draft = workspace.draft(subject);
  const state = useSyncExternalStore(draft.subscribe, draft.getState);
  const qc = useQueryClient();
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: chartKey(subject) });
    void qc.invalidateQueries({ queryKey: patientsKey });
  };
  const signOffKey = ["sign-off", subject];
  const signOff = useMutation({
    mutationKey: signOffKey,
    mutationFn: async (target: Pick<Draft, "id" | "revision"> | null) => {
      if (!target) {
        // Sign-off needs the server to hold exactly what is on screen.
        if (!(await draft.flush())) throw new Error(t("compose.signOffNeedsServer"));
      }
      const reviewed = target ?? draft.getState().saved;
      if (!reviewed) throw new Error(t("compose.signOffNeedsServer"));
      const signed = reviewed.id;
      await call((api) =>
        api.clinician.signOffDraft({ params: { draftId: signed }, payload: { expectedRevision: reviewed.revision } }),
      );
      // The server deleted the draft: drop it from the chart now, whether or not the refetch succeeds
      // (a read already in flight could otherwise put it back).
      await qc.cancelQueries({ queryKey: chartKey(subject) });
      qc.setQueryData<Chart>(chartKey(subject), (c) => c && { ...c, drafts: c.drafts.filter((x) => x.id !== signed) });
      // The composer was read-only meanwhile; still, only clear it if it holds the note just signed.
      if (!target && draft.getState().saved?.revision === reviewed.revision) draft.reset();
    },
    // Awaited: the controls stay disabled until the refetched chart no longer lists the signed draft.
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: chartKey(subject) }),
        qc.invalidateQueries({ queryKey: patientsKey }),
      ]),
  });
  /**
   * While any of this patient's drafts is being signed off (also one started before the chart was
   * left and reopened), notes cannot change or be swapped: the server deletes a draft it signs.
   */
  const signing = useIsMutating({ mutationKey: signOffKey }) > 0;
  const [openError, setOpenError] = useState<unknown>(null);
  const switchTo = async (action: (d: DraftAutosaver) => void) => {
    setOpenError(null);
    if (!(await draft.flush())) return;
    // A sign-off that started while saving may be deleting the draft about to be opened, or did.
    if (qc.isMutating({ mutationKey: signOffKey }) > 0) return;
    action(draft);
    // The note just left was saved after the chart loaded: the saved-drafts list shows it as saved.
    refresh();
  };
  /**
   * Opens a saved draft as the server holds it now: the listed copy may predate edits made since
   * (another tab, or this one before a sign-in), and loading it as saved would overwrite them.
   */
  const edit = async (draftId: string) => {
    setOpenError(null);
    if (!(await draft.flush())) return;
    try {
      await qc.refetchQueries({ queryKey: chartKey(subject), exact: true }, { throwOnError: true });
    } catch (error) {
      setOpenError(error);
      return;
    }
    await switchTo((a) => {
      // Read last: a sign-off finished meanwhile has dropped it from the chart.
      const fresh = qc.getQueryData<Chart>(chartKey(subject))?.drafts.find((x) => x.id === draftId);
      if (fresh === undefined) return;
      const { title, text, ...structured } = fresh.content;
      a.load(fresh, {
        category: fresh.category,
        labels: fresh.labels,
        title,
        text: text ?? "",
        structured,
      });
    });
  };
  const others = drafts.filter((d) => d.id !== state.saved?.id);
  const f = state.fields;

  return (
    <div className="stack-lg">
      <section className="card">
        <div className="card-head">
          <h2>{t("compose.heading")}</h2>
          <button
            type="button"
            className="small"
            onClick={() => void switchTo((d) => d.reset())}
            disabled={state.status === "empty" || signing}
          >
            {t("compose.new")}
          </button>
        </div>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            signOff.mutate(null);
          }}
        >
          <fieldset className="bare stack" disabled={signing}>
            <label>
              {t("compose.category")}
              <select value={f.category} onChange={(e) => draft.update({ category: e.target.value as CategoryId })}>
                {CATEGORY_IDS.map((c) => (
                  <option key={c} value={c}>
                    {category(c)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("compose.title")}
              <input
                id="compose-title"
                value={f.title}
                onChange={(e) => draft.update({ title: e.target.value })}
                maxLength={500}
                autoComplete="off"
              />
            </label>
            <label>
              {t("compose.details")}
              <textarea value={f.text} onChange={(e) => draft.update({ text: e.target.value })} rows={6} />
            </label>
            {f.structured && <StructuredFields fields={f.structured} />}
            <LabelPicker
              legend={t("compose.labels")}
              value={f.labels}
              onChange={(labels) => draft.update({ labels })}
            />
          </fieldset>
          <div className="compose-foot">
            <SaveStatus state={state} onRetry={() => draft.retryNow()} />
            <button className="primary" type="submit" disabled={signing || state.status === "empty" || !f.title.trim()}>
              {signing ? t("compose.signingOff") : t("compose.signOff")}
            </button>
          </div>
          {state.status === "error" && state.saved && (
            <button
              type="button"
              className="small"
              disabled={signing}
              onClick={() => {
                draft.reset();
                draft.update(f);
                refresh();
              }}
            >
              {t("compose.saveCopy")}
            </button>
          )}
          {signOff.error && <p className="error">{classify(signOff.error).message}</p>}
        </form>
      </section>
      {others.length > 0 && (
        <section className="card">
          <h2>{t("compose.drafts")}</h2>
          <ul className="rows">
            {others.map((d) => (
              <li key={d.id}>
                <div>
                  <span className="cat">{category(d.category)}</span> {d.content.title}
                  {d.content.text && <p>{d.content.text}</p>}
                  <StructuredFields fields={d.content} />
                  {d.labels.map((l) => (
                    <span className="badge warn" key={l}>
                      {label(l)}
                    </span>
                  ))}
                </div>
                <div className="row-actions">
                  <button type="button" className="small" disabled={signing} onClick={() => void edit(d.id)}>
                    {t("compose.edit")}
                  </button>
                  <button
                    type="button"
                    className="small primary"
                    onClick={() => signOff.mutate({ id: d.id, revision: d.revision })}
                    disabled={signing}
                  >
                    {t("compose.signOff")}
                  </button>
                </div>
              </li>
            ))}
          </ul>
          {openError !== null && <p className="error">{classify(openError).message}</p>}
        </section>
      )}
    </div>
  );
}

function StructuredFields({ fields }: { fields: Partial<Draft["content"]> }) {
  const { code, effectiveAt, clinicalStatus } = fields;
  if (!code && !clinicalStatus && !effectiveAt) return null;
  return (
    <p className="muted">
      {[code?.display, code?.system, code?.code, clinicalStatus, effectiveAt].filter(Boolean).join(" · ")}
    </p>
  );
}

function SaveStatus({ state, onRetry }: { state: DraftState; onRetry: () => void }) {
  const { t, time } = useI18n();
  const text = (() => {
    switch (state.status) {
      case "empty":
        return t("compose.status.empty");
      case "dirty":
        return state.fields.title.trim() ? t("compose.status.dirty") : t("compose.titleRequired");
      case "saving":
        return t("compose.status.saving");
      case "saved":
        return t("compose.status.saved", { time: state.savedAt === null ? "" : time(state.savedAt) });
      case "offline":
        return t("compose.status.offline", { time: state.retryAt === null ? "" : time(state.retryAt) });
      case "error":
        return t("compose.status.error", { error: state.error ?? "" });
    }
  })();
  const failing = state.status === "offline" || state.status === "error";
  return (
    <div className={`save-status ${state.status}`} role="status" aria-live="polite">
      <span>{text}</span>
      {failing && (
        <button type="button" className="small" onClick={onRetry}>
          {t("compose.retry")}
        </button>
      )}
    </div>
  );
}
