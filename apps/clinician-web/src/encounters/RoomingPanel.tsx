import { describeAllergy, type RecordContent, type UnitSystem } from "@glanis/domain";
import { type Dispatch, type SetStateAction, useEffect, useState, useSyncExternalStore } from "react";
import { CodePicker, codingOf } from "../clinical/CodePicker";
import { ItemLabels } from "../clinical/ItemLabels";
import { CodeTag } from "../clinical/RecordDetails";
import { useUnits } from "../clinical/settings";
import type { DocAutosaver } from "./doc-autosaver";
import { useEncounterText } from "./messages";
import {
  allergyReviewConsistent,
  bmi,
  MED_STATUSES,
  reconciliationItem,
  reviewAllergy,
  setNoKnownAllergies,
  setVital,
  VITAL_KEYS,
  type VitalKey,
  vitalInput,
  vitalIssues,
  vitalScale,
  vitalShown,
} from "./model";
import { Field, occurrenceKeys, SaveIndicator, Segmented, StaleLine } from "./shared";
import type { ClinicalSummary, Coding, MedicationReconciliationItem, NewAllergy, RoomingInput } from "./wire";

/**
 * Rooming, for a desktop or a tablet in the exam room: reason for visit, vitals (with BMI),
 * medication reconciliation and allergy review. Every change autosaves.
 */
export function RoomingPanel({
  saver,
  summary,
  editable,
  rawVitals,
  onRawVitals,
}: {
  saver: DocAutosaver<RoomingInput>;
  summary: ClinicalSummary | undefined;
  editable: boolean;
  /** Typed vital text, held by the encounter page so an unparsed entry outlives a tab switch. */
  rawVitals: RawVitals;
  onRawVitals: Dispatch<SetStateAction<RawVitals>>;
}) {
  const { et } = useEncounterText();
  const state = useSyncExternalStore(saver.subscribe, saver.getState);
  const doc = state.doc;
  if (!doc) return <p className="muted">{et("save.idle")}</p>;
  const locked = !editable || state.status === "closed";
  const set = (change: (d: RoomingInput) => RoomingInput) => saver.update(change);

  return (
    <div className="enc-rooming stack-lg">
      <div className="enc-panel-head">
        <h2>{et("room.heading")}</h2>
        <SaveIndicator
          state={state}
          onRetry={() => saver.retryNow()}
          onTheirs={() => saver.takeTheirs()}
          onMine={() => saver.keepMine()}
        />
      </div>
      {!editable && <p className="notice">{et("room.readOnly")}</p>}
      <fieldset className="bare stack-lg" disabled={locked}>
        <section className="card">
          <Field label={et("room.cc")} hint={et("room.ccHint")}>
            <textarea
              rows={2}
              maxLength={2000}
              value={doc.chiefComplaint}
              onChange={(e) => {
                const chiefComplaint = e.target.value;
                set((d) => ({ ...d, chiefComplaint }));
              }}
            />
          </Field>
        </section>
        <VitalsCard
          vitals={doc.vitals}
          raw={rawVitals}
          setRaw={onRawVitals}
          onChange={(vitals) => set((d) => ({ ...d, vitals }))}
        />
        <MedicationsCard
          items={doc.medicationReconciliation}
          summary={summary}
          onChange={(medicationReconciliation) => set((d) => ({ ...d, medicationReconciliation }))}
        />
        <AllergiesCard
          review={doc.allergyReview}
          summary={summary}
          onChange={(allergyReview) => set((d) => ({ ...d, allergyReview }))}
        />
      </fieldset>
    </div>
  );
}

export type RawVitals = Partial<Record<VitalKey, string>>;

type AllergyDetails = NonNullable<RecordContent["allergy"]>;

/** A new allergy being composed: the picked (or uncoded) substance and its details. */
interface AllergyDraft {
  readonly title: string;
  readonly code?: Coding;
  readonly type: AllergyDetails["type"];
  readonly category: AllergyDetails["category"];
  readonly criticality: NonNullable<AllergyDetails["criticality"]> | "";
  readonly reaction: string;
  readonly severity: NonNullable<AllergyDetails["severity"]> | "";
}

const EMPTY_ALLERGY: AllergyDraft = {
  title: "",
  type: "allergy",
  category: "medication",
  criticality: "",
  reaction: "",
  severity: "",
};

export function allergyFrom(d: AllergyDraft): NewAllergy {
  const reaction = d.reaction.trim();
  return {
    title: d.title,
    ...(d.code ? { code: d.code } : {}),
    type: d.type,
    category: d.category,
    ...(d.criticality ? { criticality: d.criticality } : {}),
    ...(reaction ? { reaction } : {}),
    ...(d.severity ? { severity: d.severity } : {}),
  };
}

/** A new allergy's details as the record will carry them (sign-off applies the same defaults). */
const allergyDetails = (a: NewAllergy): Pick<RecordContent, "allergy"> => ({
  allergy: {
    type: a.type ?? "allergy",
    category: a.category ?? "medication",
    ...(a.criticality ? { criticality: a.criticality } : {}),
    ...(a.reaction ? { reaction: a.reaction } : {}),
    ...(a.severity ? { severity: a.severity } : {}),
  },
});

const CONVERTED_LABELS = {
  temperatureC: "vital.temperatureC.in",
  heightCm: "vital.heightCm.in",
  weightKg: "vital.weightKg.in",
} as const;

/** Vitals whose typed text is not a number: the document still holds the previous value. */
export const unparsedVitals = (raw: RawVitals, units: UnitSystem): VitalKey[] =>
  VITAL_KEYS.filter((key) => {
    const typed = raw[key];
    return typed !== undefined && typeof vitalInput(key, typed, units) === "string";
  });

function VitalsCard({
  vitals,
  raw,
  setRaw,
  onChange,
}: {
  vitals: RoomingInput["vitals"];
  // What is typed, so "37." or "12a" can be shown while only valid numbers reach the document.
  raw: RawVitals;
  setRaw: Dispatch<SetStateAction<RawVitals>>;
  onChange: (v: RoomingInput["vitals"]) => void;
}) {
  const { et } = useEncounterText();
  const units = useUnits();
  // A value replaced from elsewhere (someone else's save, "use theirs") drops the stale typed text.
  useEffect(() => {
    setRaw((r) => {
      const next = { ...r };
      for (const key of VITAL_KEYS) {
        const typed = r[key];
        if (typed === undefined) continue;
        const parsed = vitalInput(key, typed, units);
        if (typeof parsed !== "string" && parsed !== vitals[key]) delete next[key];
      }
      return next;
    });
  }, [vitals, setRaw, units]);
  const issues = vitalIssues(vitals);
  const b = bmi(vitals);
  // Metric labels name their unit; converted vitals name the clinic's.
  const vitalLabel = (key: VitalKey, unit: string | null) => {
    const converted = units === "metric" ? undefined : CONVERTED_LABELS[key as keyof typeof CONVERTED_LABELS];
    return converted && unit ? et(converted, { unit }) : et(`vital.${key}`);
  };
  return (
    <section className="card">
      <h3>{et("room.vitals")}</h3>
      <div className="enc-vitals">
        {VITAL_KEYS.map((key) => {
          const typed = raw[key];
          const stored = vitals[key];
          const shown = typed ?? (stored === undefined ? "" : vitalShown(key, stored, units));
          const parsedInput = typed === undefined ? undefined : vitalInput(key, typed, units);
          const issue = issues.find((i) => i.key === key);
          const { min, max, unit } = vitalScale(key, units);
          const error =
            parsedInput === "invalid"
              ? et("vital.invalid")
              : parsedInput === "range" || issue?.problem === "range"
                ? et("vital.range", { min, max })
                : issue?.problem === "bp-order"
                  ? et("vital.bpOrder")
                  : null;
          return (
            <Field key={key} label={vitalLabel(key, unit)} error={error}>
              <input
                inputMode="decimal"
                autoComplete="off"
                value={shown}
                aria-invalid={error ? true : undefined}
                onChange={(e) => {
                  const text = e.target.value;
                  setRaw((r) => ({ ...r, [key]: text }));
                  const parsed = vitalInput(key, text, units);
                  if (typeof parsed !== "string") onChange(setVital(vitals, key, parsed));
                }}
              />
            </Field>
          );
        })}
        <div className="enc-field enc-bmi" aria-live="polite">
          <span className="enc-label">{et("vital.bmi")}</span>
          <output>{b ?? <span className="muted small-text">{et("vital.bmiNone")}</span>}</output>
        </div>
      </div>
    </section>
  );
}

function MedicationsCard({
  items,
  summary,
  onChange,
}: {
  items: readonly MedicationReconciliationItem[];
  summary: ClinicalSummary | undefined;
  onChange: (items: MedicationReconciliationItem[]) => void;
}) {
  const { et } = useEncounterText();
  const meds = summary?.medications ?? [];
  // Lines already reconciled for medications no longer on the chart stay visible.
  const extra = items.filter((i) => !meds.some((m) => m.recordId === i.recordId));
  const rows = [...meds, ...extra];
  const put = (line: MedicationReconciliationItem) =>
    onChange([...items.filter((i) => i.recordId !== line.recordId), line]);
  return (
    <section className="card">
      <h3>{et("room.meds")}</h3>
      {rows.length === 0 ? (
        <p className="muted">{et("room.medsNone")}</p>
      ) : (
        <ul className="enc-lines">
          {rows.map((m) => {
            const line = items.find((i) => i.recordId === m.recordId);
            if (line && summary && (extra.includes(line) || line.versionId !== m.versionId))
              return (
                <StaleLine
                  key={line.recordId}
                  title={line.title}
                  onRemove={() => onChange(items.filter((i) => i.recordId !== line.recordId))}
                />
              );
            return (
              <li key={m.recordId}>
                <span className="enc-line-title">{m.title}</span>
                <Segmented
                  label={m.title}
                  value={line?.status}
                  options={MED_STATUSES.map((v) => ({ value: v, label: et(`med.${v}`) }))}
                  onChange={(status) => put(reconciliationItem(m, status, line?.note))}
                />
                {line && line.status !== "taking" && (
                  <input
                    className="enc-line-note"
                    placeholder={et("med.note")}
                    aria-label={`${et("med.note")}: ${m.title}`}
                    maxLength={2000}
                    value={line.note ?? ""}
                    onChange={(e) => {
                      const note = e.target.value;
                      put(reconciliationItem(line, line.status, note));
                    }}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function AllergiesCard({
  review,
  summary,
  onChange,
}: {
  review: RoomingInput["allergyReview"];
  summary: ClinicalSummary | undefined;
  onChange: (r: RoomingInput["allergyReview"]) => void;
}) {
  const { et } = useEncounterText();
  const chart = summary?.allergies ?? [];
  const nka = review.state === "no-known-allergies";
  const addedKeys = occurrenceKeys(review.added, (a) => a.title);
  const [draft, setDraft] = useState<AllergyDraft | null>(null);
  const addNew = () => {
    if (!draft) return;
    onChange({ ...review, state: "reviewed", added: [...review.added, allergyFrom(draft)] });
    setDraft(null);
  };
  const patchAdded = (i: number, labels: NewAllergy["labels"]) =>
    onChange({ ...review, added: review.added.map((a, j) => (j === i ? { ...a, ...(labels ? { labels } : {}) } : a)) });
  return (
    <section className="card">
      <div className="card-head">
        <h3>{et("room.allergies")}</h3>
        {review.state !== "not-reviewed" && allergyReviewConsistent(review) && (
          <span className="badge ok">{et("allergy.reviewed")}</span>
        )}
      </div>
      <label className={nka ? "chip on enc-nka" : "chip enc-nka"}>
        <input
          type="checkbox"
          checked={nka}
          onChange={(e) => onChange(setNoKnownAllergies(review, e.target.checked, chart))}
        />
        {et("room.nka")}
      </label>
      <p className="muted small-text">{et("room.nkaHint")}</p>
      {chart.length === 0 && review.added.length === 0 && !nka && <p className="muted">{et("room.allergiesNone")}</p>}
      <ul className="enc-lines">
        {summary &&
          review.items
            .filter((i) => !chart.some((a) => a.recordId === i.recordId && a.versionId === i.versionId))
            .map((i) => (
              <StaleLine
                key={i.versionId}
                title={i.title}
                onRemove={() =>
                  onChange({
                    ...review,
                    state: "not-reviewed",
                    items: review.items.filter((x) => x.recordId !== i.recordId),
                  })
                }
              />
            ))}
        {chart.map((a) => {
          const item = review.items.find((i) => i.recordId === a.recordId && i.versionId === a.versionId);
          return (
            <li key={a.recordId}>
              <span className="enc-line-title">{a.title}</span>
              <Segmented
                label={a.title}
                value={item?.status}
                options={(["confirmed", "resolved"] as const).map((v) => ({
                  value: v,
                  label: et(`allergy.${v}`),
                  disabled: nka && v === "confirmed",
                }))}
                onChange={(status) => onChange(reviewAllergy(review, a, status))}
              />
            </li>
          );
        })}
        {review.added.map((a, i) => (
          <li key={addedKeys[i]} className="enc-line-wrap">
            <span className="enc-line-title">
              {a.title} {a.code ? <CodeTag code={a.code} /> : <span className="badge warn">Uncoded</span>}
              <span className="muted"> · {describeAllergy(allergyDetails(a))}</span>
            </span>
            <span className="badge warn">{et("allergy.new")}</span>
            <ItemLabels
              name={a.title}
              codings={[a.code]}
              value={a.labels ?? []}
              onChange={(labels) => patchAdded(i, labels)}
            />
            <button
              type="button"
              className="small"
              onClick={() => onChange({ ...review, added: review.added.filter((_, j) => j !== i) })}
            >
              {et("allergy.remove")}
            </button>
          </li>
        ))}
      </ul>
      {!nka &&
        (draft === null ? (
          <CodePicker
            domain="substance"
            label={et("allergy.substance")}
            allowUncoded
            onPick={(pick) =>
              setDraft(
                pick.kind === "coded"
                  ? {
                      ...EMPTY_ALLERGY,
                      title: pick.concept.display,
                      code: codingOf(pick.concept),
                      category: pick.concept.allergenCategory ?? "medication",
                    }
                  : { ...EMPTY_ALLERGY, title: pick.text },
              )
            }
          />
        ) : (
          <div className="enc-start stack">
            <p>
              <strong>{draft.title}</strong>{" "}
              {draft.code ? <CodeTag code={draft.code} /> : <span className="badge warn">Uncoded</span>}
            </p>
            <div className="enc-add-row enc-add-row-wide">
              <Field label={et("allergy.type")}>
                <select
                  value={draft.type}
                  onChange={(e) => setDraft({ ...draft, type: e.target.value as AllergyDraft["type"] })}
                >
                  <option value="allergy">{et("allergy.type.allergy")}</option>
                  <option value="intolerance">{et("allergy.type.intolerance")}</option>
                </select>
              </Field>
              <Field label={et("allergy.category")}>
                <select
                  value={draft.category}
                  onChange={(e) => setDraft({ ...draft, category: e.target.value as AllergyDraft["category"] })}
                >
                  {(["medication", "food", "environment", "biologic"] as const).map((c) => (
                    <option key={c} value={c}>
                      {et(`allergy.category.${c}`)}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label={et("allergy.criticality")}>
                <select
                  value={draft.criticality}
                  onChange={(e) => setDraft({ ...draft, criticality: e.target.value as AllergyDraft["criticality"] })}
                >
                  <option value="">{et("allergy.severity.none")}</option>
                  <option value="low">{et("allergy.criticality.low")}</option>
                  <option value="high">{et("allergy.criticality.high")}</option>
                  <option value="unable-to-assess">{et("allergy.criticality.unable-to-assess")}</option>
                </select>
              </Field>
            </div>
            <div className="enc-add-row">
              <Field label={et("allergy.reaction")}>
                <input
                  value={draft.reaction}
                  maxLength={1000}
                  onChange={(e) => setDraft({ ...draft, reaction: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addNew();
                    }
                  }}
                />
              </Field>
              <Field label={et("allergy.severity")}>
                <select
                  value={draft.severity}
                  onChange={(e) => setDraft({ ...draft, severity: e.target.value as AllergyDraft["severity"] })}
                >
                  <option value="">{et("allergy.severity.none")}</option>
                  <option value="mild">{et("allergy.severity.mild")}</option>
                  <option value="moderate">{et("allergy.severity.moderate")}</option>
                  <option value="severe">{et("allergy.severity.severe")}</option>
                </select>
              </Field>
            </div>
            <div className="row-actions">
              <button type="button" onClick={() => setDraft(null)}>
                {et("doc.cancel")}
              </button>
              <button type="button" className="primary" onClick={addNew}>
                {et("allergy.add")}
              </button>
            </div>
          </div>
        ))}
    </section>
  );
}
