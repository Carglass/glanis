import {
  DOSE_UNITS,
  describeDosage,
  FREQUENCIES,
  ROUTES,
  CODE_SYSTEMS as SYSTEMS,
  type TerminologyDomain,
  unitSymbol,
} from "@glanis/domain";
import { useRef, useState, useSyncExternalStore } from "react";
import { LabelPicker } from "../chart/NotesSection";
import { CodePicker, codingOf } from "../clinical/CodePicker";
import { DateInput } from "../clinical/DateInput";
import { ambiguousDecimal } from "../clinical/decimal";
import { ItemLabels, LabelSuggestions } from "../clinical/ItemLabels";
import { CodeTag } from "../clinical/RecordDetails";
import { useUnits } from "../clinical/settings";
import type { DocAutosaver } from "./doc-autosaver";
import { useEncounterText } from "./messages";
import {
  addDiagnosis,
  isStopping,
  MAX_SECTIONS,
  type MedicationStart,
  makePrimary,
  removeDiagnosis,
  type StartDraft,
  setSectionText,
  startFrom,
  templateFits,
  toggleStop,
} from "./model";
import { Field, occurrenceKeys, SaveIndicator, StaleLine } from "./shared";
import { BUILTIN_TOKENS, expandAt, expansionFor, insertAt, type SmartSource, smartTemplate } from "./smart-text";
import type {
  ActiveRecord,
  ClinicalSummary,
  Coding,
  DocumentationInput,
  NoteTemplate,
  Phrase,
  ProblemUpdate,
  RoomingInput,
} from "./wire";

const CODE_SYSTEMS = [
  { system: SYSTEMS.icd10, label: "ICD-10" },
  { system: SYSTEMS.icd10cm, label: "ICD-10-CM" },
  { system: SYSTEMS.icd11, label: "ICD-11" },
  { system: SYSTEMS.snomed, label: "SNOMED CT" },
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
  const units = useUnits();
  const state = useSyncExternalStore(saver.subscribe, saver.getState);
  const [templateError, setTemplateError] = useState(false);
  const doc = state.doc;
  if (!doc) return <p className="muted">{et("save.idle")}</p>;
  const template = templates.find((t) => t.id === doc.templateId);
  const phrases = template?.phrases ?? [];
  const src: SmartSource = {
    rooming,
    summary,
    units,
    inherit: (added, versions) =>
      saver.update((d) => ({
        ...d,
        sourceVersionIds: [...new Set([...(d.sourceVersionIds ?? []), ...versions])],
        sourceLabels: [...new Set([...(d.sourceLabels ?? []), ...added])],
      })),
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
        {doc.sourceLabels !== undefined && doc.sourceLabels.length > 0 && (
          <p>Note sensitivity inherited from chart data · {doc.sourceLabels.join(", ")}</p>
        )}
        <LabelPicker
          legend="Sensitivity labels for visit records"
          value={doc.labels}
          onChange={(labels) => set((d) => ({ ...d, labels }))}
        />
        <LabelSuggestions
          codings={doc.diagnoses.map((d) => d.code)}
          value={doc.labels}
          onApply={(label) => set((d) => ({ ...d, labels: [...new Set([...d.labels, label])].sort() }))}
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
  const addCoded = (code: Coding, title: string) =>
    set((d) => addDiagnosis(d, { code, title, addToProblemList: false, labels: [] }));
  const add = () => {
    const code = draft.code.trim();
    const title = draft.title.trim() || code;
    if (!code) return;
    addCoded({ system: draft.system, code, display: title }, title);
    setDraft({ ...draft, code: "", title: "" });
  };
  const patch = (i: number, change: Partial<DocumentationInput["diagnoses"][number]>) =>
    set((x) => ({ ...x, diagnoses: x.diagnoses.map((y, j) => (j === i ? { ...y, ...change } : y)) }));
  return (
    <section className="card">
      <h3>{et("doc.diagnoses")}</h3>
      {doc.diagnoses.length === 0 ? (
        <p className="muted">{et("doc.dx.none")}</p>
      ) : (
        <ul className="enc-lines">
          {doc.diagnoses.map((d, i) => (
            <li key={`${d.code.system}|${d.code.code}`} className="enc-line-wrap">
              <span className="enc-line-title">
                <CodeTag code={d.code} /> {d.title}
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
                  onChange={(e) => patch(i, { addToProblemList: e.target.checked })}
                />
                {et("doc.dx.problemList")}
              </label>
              {d.addToProblemList && (
                <label className="enc-inline">
                  {et("doc.dx.onset")}
                  <DateInput
                    value={d.onsetAt}
                    onChange={(onsetAt) => {
                      set((x) => ({
                        ...x,
                        diagnoses: x.diagnoses.map((y, j) => {
                          if (j !== i) return y;
                          const { onsetAt: _, ...rest } = y;
                          return onsetAt ? { ...rest, onsetAt } : rest;
                        }),
                      }));
                    }}
                  />
                </label>
              )}
              <ItemLabels
                name={d.title}
                codings={[d.code]}
                value={d.labels ?? []}
                onChange={(labels) => patch(i, { labels })}
              />
              <button type="button" className="small" onClick={() => set((x) => removeDiagnosis(x, i))}>
                {et("doc.dx.remove")}
              </button>
            </li>
          ))}
        </ul>
      )}
      <CodePicker
        domain="condition"
        label={et("doc.dx.search")}
        allowUncoded={false}
        onPick={(pick) => {
          if (pick.kind === "coded") addCoded(codingOf(pick.concept), pick.concept.display);
        }}
      />
      <details className="enc-manual">
        <summary>{et("doc.dx.manual")}</summary>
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
      </details>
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
  const setUpdate = (p: ActiveRecord, update: ProblemUpdate | null) =>
    set((d) => ({
      ...d,
      problemUpdates: [...d.problemUpdates.filter((u) => u.recordId !== p.recordId), ...(update ? [update] : [])],
    }));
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
                <span className="enc-line-title">
                  {p.title} {p.code && <CodeTag code={p.code} />}
                </span>
                <select
                  aria-label={p.title}
                  value={update?.clinicalStatus ?? ""}
                  onChange={(e) => {
                    const value = e.target.value as ProblemUpdate["clinicalStatus"] | "";
                    setUpdate(
                      p,
                      value ? { recordId: p.recordId, versionId: p.versionId, clinicalStatus: value } : null,
                    );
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
                {update?.clinicalStatus === "resolved" && (
                  <label className="enc-inline">
                    {et("doc.problems.resolvedOn")}
                    <DateInput
                      value={update.resolvedAt}
                      onChange={(resolvedAt) => {
                        const { resolvedAt: _, ...rest } = update;
                        setUpdate(p, resolvedAt ? { ...rest, resolvedAt } : rest);
                      }}
                    />
                  </label>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

type Start = MedicationStart;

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
  const [draft, setDraft] = useState<StartDraft | null>(null);
  const meds = summary?.medications ?? [];
  const changeKeys = occurrenceKeys(doc.medicationChanges, (c) => (c.action === "start" ? c.title : c.recordId));
  const stale = summary
    ? doc.medicationChanges.flatMap((c) =>
        c.action === "stop" && !meds.some((m) => m.recordId === c.recordId && m.versionId === c.versionId)
          ? [c.recordId]
          : [],
      )
    : [];
  const start = draft ? startFrom(draft) : null;
  const ambiguousDose = draft && ambiguousDecimal(draft.dose);
  const add = () => {
    if (!start) return;
    set((d) => ({ ...d, medicationChanges: [...d.medicationChanges, start] }));
    setDraft(null);
  };
  const patchStart = (i: number, change: Partial<Start>) =>
    set((d) => ({
      ...d,
      medicationChanges: d.medicationChanges.map((c, j) => (j === i && c.action === "start" ? { ...c, ...change } : c)),
    }));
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
            <span className="enc-line-title">
              {m.title}
              {describeDosage(m) && <span className="muted"> · {describeDosage(m)}</span>}
            </span>
            {isStopping(doc, m) && <span className="badge warn">{et("doc.meds.stopped")}</span>}
            <button type="button" className="small" onClick={() => set((d) => toggleStop(d, m))}>
              {isStopping(doc, m) ? et("doc.meds.undo") : et("doc.meds.stop")}
            </button>
          </li>
        ))}
        {doc.medicationChanges.map((c, i) =>
          c.action === "start" ? (
            <li key={changeKeys[i]} className="enc-line-wrap">
              <span className="enc-line-title">
                {c.title} {c.code ? <CodeTag code={c.code} /> : <span className="badge warn">Uncoded</span>}
                {describeStart(c) && <span className="muted"> · {describeStart(c)}</span>}
              </span>
              <span className="badge ok">{et("doc.meds.starting")}</span>
              <ItemLabels
                name={c.title}
                codings={[c.code]}
                value={c.labels ?? []}
                onChange={(labels) => patchStart(i, { labels })}
              />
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
      {draft === null ? (
        <CodePicker
          domain="medication"
          label={et("doc.meds.start")}
          allowUncoded
          onPick={(pick) =>
            setDraft({
              ...(pick.kind === "coded"
                ? { title: pick.concept.display, code: codingOf(pick.concept) }
                : { title: pick.text }),
              dose: "",
              unit: "mg",
              route: ROUTES[0]?.code ?? "",
              frequency: "",
              asNeeded: false,
              instructions: "",
            })
          }
        />
      ) : (
        <div className="enc-start stack">
          <p>
            <strong>{draft.title}</strong>{" "}
            {draft.code ? <CodeTag code={draft.code} /> : <span className="badge warn">Uncoded</span>}
          </p>
          <div className="enc-add-row enc-add-row-wide">
            <Field label={et("doc.meds.dose")} error={ambiguousDose && et("doc.meds.ambiguousDose", ambiguousDose)}>
              <input
                inputMode="decimal"
                value={draft.dose}
                aria-invalid={start === null || undefined}
                onChange={(e) => setDraft({ ...draft, dose: e.target.value })}
              />
            </Field>
            <Field label={et("doc.meds.unit")}>
              <select value={draft.unit} onChange={(e) => setDraft({ ...draft, unit: e.target.value })}>
                {DOSE_UNITS.map((u) => (
                  <option key={u} value={u}>
                    {unitSymbol(u)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={et("doc.meds.route")}>
              <select value={draft.route} onChange={(e) => setDraft({ ...draft, route: e.target.value })}>
                <option value="">—</option>
                {ROUTES.map((r) => (
                  <option key={r.code} value={r.code}>
                    {r.display}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={et("doc.meds.frequency")}>
              <select value={draft.frequency} onChange={(e) => setDraft({ ...draft, frequency: e.target.value })}>
                <option value="">—</option>
                {FREQUENCIES.map((f) => (
                  <option key={f.code} value={f.code}>
                    {f.display}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <label className="enc-inline">
            <input
              type="checkbox"
              checked={draft.asNeeded}
              onChange={(e) => setDraft({ ...draft, asNeeded: e.target.checked })}
            />
            {et("doc.meds.asNeeded")}
          </label>
          <Field label={et("doc.meds.instructions")}>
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
          <div className="row-actions">
            <button type="button" onClick={() => setDraft(null)}>
              {et("doc.cancel")}
            </button>
            <button type="button" className="primary" onClick={add} disabled={start === null}>
              {et("doc.meds.add")}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

const describeStart = (c: Start) =>
  describeDosage({
    medication: {
      status: "active",
      source: "prescribed",
      dosage: {
        ...(c.dose ? { dose: c.dose } : {}),
        ...(c.route ? { route: c.route } : {}),
        ...(c.frequency ? { frequency: c.frequency } : {}),
        ...(c.asNeeded ? { asNeeded: true } : {}),
      },
    },
  }) + (c.instructions ? ` — ${c.instructions}` : "");

const ORDER_KINDS = ["lab", "imaging", "referral", "prescription"] as const;
type OrderKind = (typeof ORDER_KINDS)[number];
/** Where each order kind is picked from. A name typed by hand is the uncoded escape hatch. */
const ORDER_DOMAINS: Record<OrderKind, TerminologyDomain> = {
  lab: "lab",
  imaging: "procedure",
  referral: "procedure",
  prescription: "medication",
};
const ORDER_FIND = {
  lab: "doc.orders.findLab",
  imaging: "doc.orders.findImaging",
  referral: "doc.orders.findReferral",
  prescription: "doc.orders.findMedication",
} as const;

/** Labs, imaging, referrals and prescriptions: published at sign-off (prescriptions as medications). */
function OrdersCard({ doc, set }: { doc: DocumentationInput; set: Set }) {
  const { et } = useEncounterText();
  const [kind, setKind] = useState<OrderKind>("lab");
  // Picked from the terminology or explicitly recorded as Uncoded.
  const [draft, setDraft] = useState<{ title: string; code?: Coding; instructions: string } | null>(null);
  const orders = doc.orders ?? [];
  const keys = occurrenceKeys(orders, (o) => `${o.kind}:${o.title}`);
  const ready =
    draft !== null &&
    orders.length < 50 &&
    draft.title !== "" &&
    draft.instructions.trim() !== "" &&
    !orders.some((o) => o.kind === kind && o.title === draft.title && o.instructions === draft.instructions.trim());
  const add = () => {
    if (!ready) return;
    const order = {
      kind,
      title: draft.title,
      instructions: draft.instructions.trim(),
      ...(draft.code ? { code: draft.code } : {}),
    };
    set((d) => ({ ...d, orders: [...(d.orders ?? []), order] }));
    setDraft(null);
  };
  return (
    <section className="card">
      <h3>{et("doc.orders")}</h3>
      <p className="muted">{et("doc.orders.delivery")}</p>
      <ul className="enc-lines">
        {orders.map((o, i) => (
          <li key={keys[i]} className="enc-line-wrap">
            <span className="badge">{et(`doc.orders.kind.${o.kind}`)}</span>
            <span className="enc-line-title">
              {o.title} {o.code ? <CodeTag code={o.code} /> : <span className="badge warn">Uncoded</span>}
              <span className="muted"> · {o.instructions}</span>
            </span>
            <ItemLabels
              name={o.title}
              codings={[o.code]}
              value={o.labels ?? []}
              onChange={(labels) =>
                set((d) => ({ ...d, orders: (d.orders ?? []).map((x, j) => (j === i ? { ...x, labels } : x)) }))
              }
            />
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
          <select
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as OrderKind);
              setDraft(null);
            }}
          >
            {ORDER_KINDS.map((k) => (
              <option key={k} value={k}>
                {et(`doc.orders.kind.${k}`)}
              </option>
            ))}
          </select>
        </Field>
        {draft === null ? (
          <CodePicker
            key={kind}
            domain={ORDER_DOMAINS[kind]}
            label={et(ORDER_FIND[kind])}
            allowUncoded
            onPick={(pick) =>
              setDraft(
                pick.kind === "coded"
                  ? { title: pick.concept.display, code: codingOf(pick.concept), instructions: "" }
                  : { title: pick.text.trim(), instructions: "" },
              )
            }
          />
        ) : (
          <>
            <p>
              <strong>{draft.title}</strong>{" "}
              {draft.code ? <CodeTag code={draft.code} /> : <span className="badge warn">Uncoded</span>}
            </p>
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
            <div className="row-actions">
              <button type="button" onClick={() => setDraft(null)}>
                {et("doc.cancel")}
              </button>
              <button type="button" onClick={add} disabled={!ready}>
                {et("doc.add")}
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}

function ProceduresCard({ doc, set }: { doc: DocumentationInput; set: Set }) {
  const { et } = useEncounterText();
  const [draft, setDraft] = useState<{ title: string; code?: Coding; performedAt: string; performer: string } | null>(
    null,
  );
  const procedureKeys = occurrenceKeys(doc.procedures, (p) => p.title);
  const add = () => {
    if (!draft) return;
    const performer = draft.performer.trim();
    const procedure: DocumentationInput["procedures"][number] = {
      title: draft.title,
      ...(draft.code ? { code: draft.code } : {}),
      ...(draft.performedAt ? { performedAt: draft.performedAt } : {}),
      ...(performer ? { performer } : {}),
    };
    set((d) => ({ ...d, procedures: [...d.procedures, procedure] }));
    setDraft(null);
  };
  return (
    <section className="card">
      <h3>{et("doc.procedures")}</h3>
      <ul className="enc-lines">
        {doc.procedures.map((p, i) => (
          <li key={procedureKeys[i]} className="enc-line-wrap">
            <span className="enc-line-title">
              {p.title} {p.code ? <CodeTag code={p.code} /> : <span className="badge warn">Uncoded</span>}
              {(p.performedAt || p.performer) && (
                <span className="muted"> · {[p.performedAt, p.performer].filter(Boolean).join(" · ")}</span>
              )}
            </span>
            <ItemLabels
              name={p.title}
              codings={[p.code]}
              value={p.labels ?? []}
              onChange={(labels) =>
                set((d) => ({ ...d, procedures: d.procedures.map((x, j) => (j === i ? { ...x, labels } : x)) }))
              }
            />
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
      {draft === null ? (
        <CodePicker
          domain="procedure"
          label={et("doc.procedures.add")}
          allowUncoded
          onPick={(pick) =>
            setDraft({
              ...(pick.kind === "coded"
                ? { title: pick.concept.display, code: codingOf(pick.concept) }
                : { title: pick.text }),
              performedAt: "",
              performer: "",
            })
          }
        />
      ) : (
        <div className="enc-start stack">
          <p>
            <strong>{draft.title}</strong>{" "}
            {draft.code ? <CodeTag code={draft.code} /> : <span className="badge warn">Uncoded</span>}
          </p>
          <div className="enc-add-row">
            <Field label={et("doc.procedures.date")} hint={et("doc.procedures.dateHint")}>
              <DateInput value={draft.performedAt} onChange={(performedAt) => setDraft({ ...draft, performedAt })} />
            </Field>
            <Field label={et("doc.procedures.performer")} hint={et("doc.procedures.performerHint")}>
              <input
                value={draft.performer}
                maxLength={200}
                onChange={(e) => setDraft({ ...draft, performer: e.target.value })}
              />
            </Field>
            <div className="row-actions">
              <button type="button" onClick={() => setDraft(null)}>
                {et("doc.cancel")}
              </button>
              <button type="button" className="primary" onClick={add}>
                {et("doc.add")}
              </button>
            </div>
          </div>
        </div>
      )}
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
