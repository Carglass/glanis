import { RecordId } from "@glanis/domain";
import { useRef, useState, useSyncExternalStore } from "react";
import { LabelPicker } from "../chart/NotesSection";
import type { DocAutosaver } from "./doc-autosaver";
import { useEncounterText } from "./messages";
import { addDiagnosis, MAX_SECTIONS, makePrimary, removeDiagnosis, setSectionText, templateFits } from "./model";
import { Field, occurrenceKeys, SaveIndicator, StaleLine } from "./shared";
import { BUILTIN_TOKENS, expandAt, expansionFor, insertAt, type SmartSource, smartTemplate } from "./smart-text";
import type { ClinicalSummary, DocumentationInput, NoteTemplate, Phrase, ProblemUpdate, RoomingInput } from "./wire";

const CODE_SYSTEMS = [
  { system: "http://hl7.org/fhir/sid/icd-10", label: "ICD-10" },
  { system: "http://snomed.info/sct", label: "SNOMED CT" },
] as const;

/**
 * The visit note: template sections with smart text, coded diagnoses, and inline chart maintenance
 * (problem status, medication starts and stops, procedures, care plan), all staged in the note and
 * published to the chart only when the encounter is signed. Every change autosaves.
 */
export function DocumentationPanel({
  saver,
  templates,
  summary,
  rooming,
  editable,
}: {
  saver: DocAutosaver<DocumentationInput>;
  templates: readonly NoteTemplate[];
  summary: ClinicalSummary | undefined;
  rooming: RoomingInput;
  editable: boolean;
}) {
  const { et } = useEncounterText();
  const state = useSyncExternalStore(saver.subscribe, saver.getState);
  const [templateError, setTemplateError] = useState(false);
  const doc = state.doc;
  if (!doc) return <p className="muted">{et("save.idle")}</p>;
  const template = templates.find((t) => t.id === doc.templateId);
  const phrases = template?.phrases ?? [];
  const src: SmartSource = {
    rooming,
    summary,
    inherit: (added) =>
      saver.update((d) => ({ ...d, sourceLabels: [...new Set([...(d.sourceLabels ?? []), ...added])] })),
  };
  const required = new Set(template?.sections.filter((s) => s.required).map((s) => s.key));
  const locked = !editable || state.status === "closed";
  const set = (change: (d: DocumentationInput) => DocumentationInput) => saver.update(change);

  return (
    <div className="enc-doc stack-lg">
      <div className="enc-panel-head">
        <h2>{et("doc.heading")}</h2>
        <SaveIndicator
          state={state}
          onRetry={() => saver.retryNow()}
          onTheirs={() => saver.takeTheirs()}
          onMine={() => saver.keepMine()}
        />
      </div>
      {state.status === "closed" && <UnsavedCopy doc={doc} />}
      <fieldset className="bare stack-lg" disabled={locked}>
        <section className="card stack">
          <div className="enc-template">
            <Field label={et("doc.template")}>
              <select
                value={doc.templateId ?? ""}
                onChange={(e) => {
                  const next = templates.find((t) => t.id === e.target.value);
                  if (!next) return;
                  // Written sections are never dropped, so a switch that would exceed the limit waits.
                  const fits = templateFits(doc, next);
                  setTemplateError(!fits);
                  if (fits) set((d) => smartTemplate(d, next, src));
                }}
              >
                {doc.templateId === null && <option value="" />}
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </Field>
            {templateError && <p className="error">{et("doc.templateTooMany", { max: MAX_SECTIONS })}</p>}
            <p className="muted small-text">{et("doc.insertHint")}</p>
          </div>
          {doc.sections.map((s) => (
            <SectionEditor
              key={s.key}
              title={s.title}
              text={s.text}
              required={required.has(s.key)}
              phrases={phrases}
              src={src}
              onChange={(text) => set((d) => setSectionText(d, s.key, text))}
            />
          ))}
        </section>
        <DiagnosesCard doc={doc} set={set} />
        <ProblemsCard doc={doc} summary={summary} set={set} />
        <MedicationChangesCard doc={doc} summary={summary} set={set} />
        <OrdersCard doc={doc} set={set} />
        <ProceduresCard doc={doc} set={set} />
        {!!doc.sourceLabels?.length && (
          <p>Note sensitivity inherited from chart data · {doc.sourceLabels.join(", ")}</p>
        )}
        <LabelPicker
          legend="Sensitivity labels for visit records"
          value={doc.labels}
          onChange={(labels) => set((d) => ({ ...d, labels }))}
        />
        <section className="card">
          <Field label={et("doc.carePlan")}>
            <textarea
              rows={3}
              maxLength={20_000}
              value={doc.carePlan}
              onChange={(e) => {
                const carePlan = e.target.value;
                set((d) => ({ ...d, carePlan }));
              }}
            />
          </Field>
        </section>
      </fieldset>
    </div>
  );
}

function SectionEditor({
  title,
  text,
  required,
  phrases,
  src,
  onChange,
}: {
  title: string;
  text: string;
  required: boolean;
  phrases: readonly Phrase[];
  src: SmartSource;
  onChange: (text: string) => void;
}) {
  const { et } = useEncounterText();
  const ref = useRef<HTMLTextAreaElement>(null);
  /** Applies an edit and puts the caret after it once React has rendered the new value. */
  const apply = (next: { text: string; caret: number }) => {
    onChange(next.text);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (el) {
        el.focus();
        el.setSelectionRange(next.caret, next.caret);
      }
    });
  };
  const tokens = [
    ...BUILTIN_TOKENS.map((t) => ({ token: t, label: et(`doc.token.${t}`) })),
    ...phrases.map((p) => ({ token: p.trigger, label: p.trigger })),
  ];
  return (
    <div className="enc-section">
      <div className="enc-section-head">
        <span className="enc-label">
          {title}
          {required && <span className="enc-req"> · {et("doc.required")}</span>}
        </span>
        <select
          className="enc-insert"
          value=""
          aria-label={`${et("doc.insert")} ${title}`}
          onChange={(e) => {
            const expansion = expansionFor(e.target.value, phrases, src);
            const el = ref.current;
            if (expansion !== null) apply(insertAt(text, el?.selectionStart ?? text.length, expansion));
          }}
        >
          <option value="">{et("doc.insert")}</option>
          {tokens.map((t) => (
            <option key={t.token} value={t.token}>
              {t.label}
            </option>
          ))}
        </select>
      </div>
      <textarea
        ref={ref}
        aria-label={title}
        aria-required={required || undefined}
        rows={4}
        maxLength={20_000}
        value={text}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Tab" || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
          const el = e.currentTarget;
          if (el.selectionStart !== el.selectionEnd) return;
          const expanded = expandAt(text, el.selectionStart, phrases, src);
          if (!expanded) return;
          e.preventDefault();
          apply(expanded);
        }}
      />
    </div>
  );
}

type Set = (change: (d: DocumentationInput) => DocumentationInput) => void;

function DiagnosesCard({ doc, set }: { doc: DocumentationInput; set: Set }) {
  const { et } = useEncounterText();
  const [draft, setDraft] = useState({ system: CODE_SYSTEMS[0].system as string, code: "", title: "" });
  const add = () => {
    const code = draft.code.trim();
    const title = draft.title.trim() || code;
    if (!code) return;
    set((d) =>
      addDiagnosis(d, { code: { system: draft.system, code, display: title }, title, addToProblemList: false }),
    );
    setDraft({ ...draft, code: "", title: "" });
  };
  return (
    <section className="card">
      <h3>{et("doc.diagnoses")}</h3>
      {doc.diagnoses.length === 0 ? (
        <p className="muted">{et("doc.dx.none")}</p>
      ) : (
        <ul className="enc-lines">
          {doc.diagnoses.map((d, i) => (
            <li key={`${d.code.system}|${d.code.code}`}>
              <span className="enc-line-title">
                <code className="enc-code">{d.code.code}</code> {d.title}
              </span>
              <label className="enc-inline">
                <input
                  type="radio"
                  name="primary-dx"
                  checked={d.primary}
                  onChange={() => set((x) => makePrimary(x, i))}
                />
                {et("doc.dx.primary")}
              </label>
              <label className="enc-inline">
                <input
                  type="checkbox"
                  checked={d.addToProblemList}
                  onChange={(e) => {
                    const addToProblemList = e.target.checked;
                    set((x) => ({
                      ...x,
                      diagnoses: x.diagnoses.map((y, j) => (j === i ? { ...y, addToProblemList } : y)),
                    }));
                  }}
                />
                {et("doc.dx.problemList")}
              </label>
              <button type="button" className="small" onClick={() => set((x) => removeDiagnosis(x, i))}>
                {et("doc.dx.remove")}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="enc-add-row">
        <Field label={et("doc.dx.system")}>
          <select value={draft.system} onChange={(e) => setDraft({ ...draft, system: e.target.value })}>
            {CODE_SYSTEMS.map((c) => (
              <option key={c.system} value={c.system}>
                {c.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label={et("doc.dx.code")}>
          <input
            value={draft.code}
            maxLength={100}
            autoComplete="off"
            onChange={(e) => setDraft({ ...draft, code: e.target.value })}
          />
        </Field>
        <Field label={et("doc.dx.title")}>
          <input
            value={draft.title}
            maxLength={500}
            onChange={(e) => setDraft({ ...draft, title: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                add();
              }
            }}
          />
        </Field>
        <button type="button" onClick={add} disabled={!draft.code.trim()}>
          {et("doc.dx.add")}
        </button>
      </div>
    </section>
  );
}

function ProblemsCard({
  doc,
  summary,
  set,
}: {
  doc: DocumentationInput;
  summary: ClinicalSummary | undefined;
  set: Set;
}) {
  const { et } = useEncounterText();
  const problems = summary?.problems ?? [];
  // Staged updates for entries the chart no longer lists (retracted meanwhile): signing refuses them.
  const stale = summary
    ? doc.problemUpdates.filter((u) => !problems.some((p) => p.recordId === u.recordId && p.versionId === u.versionId))
    : [];
  return (
    <section className="card">
      <h3>{et("doc.problems")}</h3>
      {problems.length === 0 && stale.length === 0 ? (
        <p className="muted">{et("doc.problems.none")}</p>
      ) : (
        <ul className="enc-lines">
          {stale.map((u) => (
            <StaleLine
              key={u.versionId}
              title={`${u.recordId} → ${et(`doc.problems.${u.clinicalStatus}`)}`}
              onRemove={() =>
                set((d) => ({ ...d, problemUpdates: d.problemUpdates.filter((x) => x.recordId !== u.recordId) }))
              }
            />
          ))}
          {problems.map((p) => {
            const update = doc.problemUpdates.find((u) => u.recordId === p.recordId && u.versionId === p.versionId);
            return (
              <li key={p.recordId}>
                <span className="enc-line-title">{p.title}</span>
                <select
                  aria-label={p.title}
                  value={update?.clinicalStatus ?? ""}
                  onChange={(e) => {
                    const value = e.target.value as ProblemUpdate["clinicalStatus"] | "";
                    set((d) => ({
                      ...d,
                      problemUpdates: [
                        ...d.problemUpdates.filter((u) => u.recordId !== p.recordId),
                        ...(value ? [{ recordId: p.recordId, versionId: p.versionId, clinicalStatus: value }] : []),
                      ],
                    }));
                  }}
                >
                  <option value="">{et("doc.problems.keep")}</option>
                  {(["active", "resolved", "inactive"] as const)
                    .filter((s) => s !== (p.clinicalStatus ?? "active"))
                    .map((s) => (
                      <option key={s} value={s}>
                        {et(`doc.problems.${s}`)}
                      </option>
                    ))}
                </select>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function MedicationChangesCard({
  doc,
  summary,
  set,
}: {
  doc: DocumentationInput;
  summary: ClinicalSummary | undefined;
  set: Set;
}) {
  const { et } = useEncounterText();
  const [draft, setDraft] = useState({ title: "", instructions: "" });
  const meds = summary?.medications ?? [];
  const changeKeys = occurrenceKeys(doc.medicationChanges, (c) => (c.action === "start" ? c.title : c.recordId));
  const stopping = new Set<string>(doc.medicationChanges.flatMap((m) => (m.action === "stop" ? [m.recordId] : [])));
  const stale = summary
    ? doc.medicationChanges.flatMap((c) =>
        c.action === "stop" && !meds.some((m) => m.recordId === c.recordId && m.versionId === c.versionId)
          ? [c.recordId]
          : [],
      )
    : [];
  const start = () => {
    const title = draft.title.trim();
    if (!title) return;
    const instructions = draft.instructions.trim();
    set((d) => ({
      ...d,
      medicationChanges: [
        ...d.medicationChanges,
        { action: "start" as const, title, ...(instructions ? { instructions } : {}) },
      ],
    }));
    setDraft({ title: "", instructions: "" });
  };
  return (
    <section className="card">
      <h3>{et("doc.meds")}</h3>
      <ul className="enc-lines">
        {stale.map((id) => (
          <StaleLine
            key={`stale-${id}`}
            title={`${et("doc.meds.stopped")}: ${id}`}
            onRemove={() =>
              set((d) => ({
                ...d,
                medicationChanges: d.medicationChanges.filter((c) => !(c.action === "stop" && c.recordId === id)),
              }))
            }
          />
        ))}
        {meds.map((m) => (
          <li key={m.recordId}>
            <span className="enc-line-title">{m.title}</span>
            {stopping.has(m.recordId) && <span className="badge warn">{et("doc.meds.stopped")}</span>}
            <button
              type="button"
              className="small"
              onClick={() =>
                set((d) => ({
                  ...d,
                  medicationChanges: stopping.has(m.recordId)
                    ? d.medicationChanges.filter((c) => !(c.action === "stop" && c.recordId === m.recordId))
                    : [
                        ...d.medicationChanges,
                        { action: "stop" as const, recordId: RecordId.make(m.recordId), versionId: m.versionId },
                      ],
                }))
              }
            >
              {stopping.has(m.recordId) ? et("doc.meds.undo") : et("doc.meds.stop")}
            </button>
          </li>
        ))}
        {doc.medicationChanges.map((c, i) =>
          c.action === "start" ? (
            <li key={changeKeys[i]}>
              <span className="enc-line-title">
                {c.title}
                {c.instructions && <span className="muted"> · {c.instructions}</span>}
              </span>
              <span className="badge ok">{et("doc.meds.starting")}</span>
              <button
                type="button"
                className="small"
                onClick={() => set((d) => ({ ...d, medicationChanges: d.medicationChanges.filter((_, j) => j !== i) }))}
              >
                {et("doc.meds.undo")}
              </button>
            </li>
          ) : null,
        )}
      </ul>
      <div className="enc-add-row">
        <Field label={et("doc.meds.start")}>
          <input value={draft.title} maxLength={500} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
        </Field>
        <Field label={et("doc.meds.instructions")}>
          <input
            value={draft.instructions}
            maxLength={2000}
            onChange={(e) => setDraft({ ...draft, instructions: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                start();
              }
            }}
          />
        </Field>
        <button type="button" onClick={start} disabled={!draft.title.trim()}>
          {et("doc.add")}
        </button>
      </div>
    </section>
  );
}

const ORDER_KINDS = ["lab", "imaging", "referral", "prescription"] as const;
type OrderKind = (typeof ORDER_KINDS)[number];

/** Labs, imaging, referrals and prescriptions: published at sign-off (prescriptions as medications). */
function OrdersCard({ doc, set }: { doc: DocumentationInput; set: Set }) {
  const { et } = useEncounterText();
  const [draft, setDraft] = useState<{ kind: OrderKind; title: string; instructions: string }>({
    kind: "lab",
    title: "",
    instructions: "",
  });
  const orders = doc.orders ?? [];
  const keys = occurrenceKeys(orders, (o) => `${o.kind}:${o.title}`);
  const ready =
    orders.length < 50 &&
    draft.title.trim() !== "" &&
    draft.instructions.trim() !== "" &&
    !orders.some(
      (o) => o.kind === draft.kind && o.title === draft.title.trim() && o.instructions === draft.instructions.trim(),
    );
  const add = () => {
    if (!ready) return;
    const order = { kind: draft.kind, title: draft.title.trim(), instructions: draft.instructions.trim() };
    set((d) => ({ ...d, orders: [...(d.orders ?? []), order] }));
    setDraft({ ...draft, title: "", instructions: "" });
  };
  return (
    <section className="card">
      <h3>{et("doc.orders")}</h3>
      <p className="muted">{et("doc.orders.delivery")}</p>
      <ul className="enc-lines">
        {orders.map((o, i) => (
          <li key={keys[i]}>
            <span className="badge">{et(`doc.orders.kind.${o.kind}`)}</span>
            <span className="enc-line-title">
              {o.title}
              <span className="muted"> · {o.instructions}</span>
            </span>
            <button
              type="button"
              className="small"
              onClick={() => set((d) => ({ ...d, orders: (d.orders ?? []).filter((_, j) => j !== i) }))}
            >
              {et("doc.dx.remove")}
            </button>
          </li>
        ))}
      </ul>
      <div className="enc-add-row">
        <Field label={et("doc.orders.kind")}>
          <select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as OrderKind })}>
            {ORDER_KINDS.map((k) => (
              <option key={k} value={k}>
                {et(`doc.orders.kind.${k}`)}
              </option>
            ))}
          </select>
        </Field>
        <Field label={et("doc.orders.title")}>
          <input value={draft.title} maxLength={500} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
        </Field>
        <Field label={et("doc.orders.instructions")}>
          <input
            value={draft.instructions}
            maxLength={2000}
            onChange={(e) => setDraft({ ...draft, instructions: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                add();
              }
            }}
          />
        </Field>
        <button type="button" onClick={add} disabled={!ready}>
          {et("doc.add")}
        </button>
      </div>
    </section>
  );
}

function ProceduresCard({ doc, set }: { doc: DocumentationInput; set: Set }) {
  const { et } = useEncounterText();
  const [title, setTitle] = useState("");
  const procedureKeys = occurrenceKeys(doc.procedures, (p) => p.title);
  const add = () => {
    const t = title.trim();
    if (!t) return;
    set((d) => ({ ...d, procedures: [...d.procedures, { title: t }] }));
    setTitle("");
  };
  return (
    <section className="card">
      <h3>{et("doc.procedures")}</h3>
      <ul className="enc-lines">
        {doc.procedures.map((p, i) => (
          <li key={procedureKeys[i]}>
            <span className="enc-line-title">{p.title}</span>
            <button
              type="button"
              className="small"
              onClick={() => set((d) => ({ ...d, procedures: d.procedures.filter((_, j) => j !== i) }))}
            >
              {et("doc.dx.remove")}
            </button>
          </li>
        ))}
      </ul>
      <div className="enc-add-row">
        <Field label={et("doc.procedures.add")}>
          <input
            value={title}
            maxLength={500}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                add();
              }
            }}
          />
        </Field>
        <button type="button" onClick={add} disabled={!title.trim()}>
          {et("doc.add")}
        </button>
      </div>
    </section>
  );
}

/** The encounter closed under unsaved edits: show them so they can go into an addendum. */
export function UnsavedCopy({ doc }: { doc: DocumentationInput | RoomingInput }) {
  const { et } = useEncounterText();
  const text =
    "sections" in doc
      ? doc.sections
          .filter((s) => s.text.trim())
          .map((s) => `${s.title}\n${s.text}`)
          .join("\n\n")
      : doc.chiefComplaint;
  const structured = "sections" in doc ? { ...doc, sections: undefined } : { ...doc, chiefComplaint: undefined };
  return (
    <div className="notice stack">
      <span>{et("save.copyHint")}</span>
      <textarea
        aria-label={"sections" in doc ? et("enc.tab.documentation") : et("enc.tab.rooming")}
        readOnly
        rows={10}
        value={[text, JSON.stringify(structured, null, 2)].filter(Boolean).join("\n\n")}
      />
    </div>
  );
}
