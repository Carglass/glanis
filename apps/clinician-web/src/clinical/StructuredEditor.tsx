import type { Concept } from "@glanis/api-contract";
import {
  type CategoryId,
  type Coding,
  DOSE_UNITS,
  FREQUENCIES,
  type LabObservation,
  type MedicationDetails,
  MODALITIES,
  medicationStatus,
  type RecordContent,
  ROUTES,
  type TerminologyDomain,
  unitSymbol,
} from "@glanis/domain";
import { type ReactNode, useState } from "react";
import { CodePicker, codingOf } from "./CodePicker";
import { DateInput } from "./DateInput";
import { ambiguousDecimal, parseDecimal } from "./decimal";
import { CodeTag, RecordDetails } from "./RecordDetails";

export type Structured = Omit<RecordContent, "title" | "text">;

const DOMAINS: Partial<Record<CategoryId, TerminologyDomain>> = {
  conditions: "condition",
  allergies: "substance",
  medications: "medication",
  procedures: "procedure",
};

/** Whether the composer offers structured fields for a category. */
export const hasStructuredEditor = (category: CategoryId) =>
  category in DOMAINS || category === "results" || category === "imaging";

/** Drops one optional key, so a cleared field leaves no `undefined` behind in the canonical content. */
function without<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const { [key]: _, ...rest } = value;
  return rest;
}

/** Sets or clears one optional key. */
function put<T extends object, K extends keyof T>(value: T, key: K, next: T[K] | undefined | ""): T {
  return next === undefined || next === "" ? (without(value, key) as T) : { ...value, [key]: next };
}

/** What a decimal looks like part-way through typing: `-`, `3.`, `0,5`. */
const PARTIAL_DECIMAL = /^\s*-?\d*(?:[.,]\d*)?\s*$/;

/**
 * A decimal input that keeps what is typed (`3.`, `0,`) while it still means the stored number, so the
 * next digit lands after the separator. Keystrokes that cannot form a number are ignored, and leaving
 * the field shows the stored number, so an unfinished `-` or `.` never looks like an entered value.
 * An ambiguous `1,000` stores nothing, stays visible and blocks the form until it is rewritten.
 */
export function DecimalInput({
  value,
  onChange,
}: {
  value: number | undefined;
  onChange: (n: number | undefined) => void;
}) {
  const [raw, setRaw] = useState("");
  const shown = parseDecimal(raw) === value ? raw : (value?.toString() ?? "");
  const ambiguous = ambiguousDecimal(shown);
  const problem = ambiguous ? `Type ${ambiguous.whole} or ${ambiguous.decimal}` : "";
  return (
    <>
      <input
        ref={(el) => {
          el?.setCustomValidity(problem);
        }}
        inputMode="decimal"
        value={shown}
        aria-invalid={ambiguous !== null || undefined}
        onChange={(e) => {
          if (!PARTIAL_DECIMAL.test(e.target.value)) return;
          setRaw(e.target.value);
          onChange(parseDecimal(e.target.value));
        }}
        onBlur={() => {
          if (!ambiguous) setRaw("");
        }}
      />
      {problem && (
        <span role="alert" className="error">
          {problem}
        </span>
      )}
    </>
  );
}

/**
 * The structured, coded fields of a composed record, by category: the coded concept, statuses and
 * dates, allergy details, dosage, lab observations with reference ranges, or imaging metadata.
 * Picking a concept fills an empty title.
 */
export function StructuredEditor({
  category,
  value,
  title,
  onChange,
}: {
  category: CategoryId;
  value: Structured;
  title: string;
  onChange: (structured: Structured, title?: string) => void;
}) {
  const domain = DOMAINS[category];
  const pickCode = (concept: Concept, extra: Partial<Structured> = {}) =>
    onChange({ ...value, ...extra, code: codingOf(concept) }, title.trim() ? undefined : concept.display);
  return (
    <fieldset className="structured stack">
      <legend>Structured entry</legend>
      {domain && (
        <div className="structured-code">
          {value.code ? (
            <p>
              <CodeTag code={value.code} /> {value.code.display}{" "}
              <button type="button" className="small" onClick={() => onChange(without(value, "code"))}>
                Change code
              </button>
            </p>
          ) : (
            <>
              <CodePicker
                domain={domain}
                label="Code"
                allowUncoded={false}
                onPick={(pick) => {
                  if (pick.kind !== "coded") return;
                  if (category === "allergies")
                    pickCode(pick.concept, {
                      allergy: {
                        type: value.allergy?.type ?? "allergy",
                        ...value.allergy,
                        category: pick.concept.allergenCategory ?? value.allergy?.category ?? "medication",
                      },
                    });
                  else pickCode(pick.concept);
                }}
              />
              <p className="muted small-text">
                <span className="badge warn">Uncoded</span> Without a code this entry is recorded as uncoded.
              </p>
            </>
          )}
        </div>
      )}
      {category === "conditions" && <ConditionFields value={value} onChange={onChange} />}
      {category === "allergies" && <AllergyFields value={value} onChange={onChange} />}
      {category === "medications" && <MedicationFields value={value} onChange={onChange} />}
      {category === "procedures" && <ProcedureFields value={value} onChange={onChange} />}
      {category === "results" && <ResultFields value={value} onChange={onChange} />}
      {category === "imaging" && <ImagingFields value={value} onChange={onChange} />}
    </fieldset>
  );
}

interface FieldsProps {
  readonly value: Structured;
  readonly onChange: (structured: Structured) => void;
}

function Labeled({ label, children }: { label: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is passed in as `children`.
    <label className="structured-field">
      <span>{label}</span>
      {children}
    </label>
  );
}

function DateField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string | undefined;
  onChange: (v: string) => void;
}) {
  return (
    <Labeled label={label}>
      <DateInput value={value} onChange={onChange} />
    </Labeled>
  );
}

function ConditionFields({ value, onChange }: FieldsProps) {
  const status = value.clinicalStatus ?? "active";
  return (
    <div className="structured-row">
      <Labeled label="Clinical status">
        <select
          value={status}
          onChange={(e) => {
            const next = e.target.value as NonNullable<Structured["clinicalStatus"]>;
            const base = { ...value, clinicalStatus: next };
            onChange(next === "active" ? without(base, "resolvedAt") : base);
          }}
        >
          <option value="active">Active</option>
          <option value="resolved">Resolved</option>
          <option value="inactive">Inactive</option>
        </select>
      </Labeled>
      <DateField label="Onset" value={value.onsetAt} onChange={(v) => onChange(put(value, "onsetAt", v))} />
      {status !== "active" && (
        <DateField
          label="Resolved on"
          value={value.resolvedAt}
          onChange={(v) => onChange(put(value, "resolvedAt", v))}
        />
      )}
    </div>
  );
}

function AllergyFields({ value, onChange }: FieldsProps) {
  const a = value.allergy ?? { type: "allergy" as const, category: "medication" as const };
  const set = (next: typeof a) => onChange({ ...value, allergy: next });
  return (
    <div className="structured-row">
      <Labeled label="Type">
        <select value={a.type} onChange={(e) => set({ ...a, type: e.target.value as typeof a.type })}>
          <option value="allergy">Allergy</option>
          <option value="intolerance">Intolerance</option>
        </select>
      </Labeled>
      <Labeled label="Allergen category">
        <select value={a.category} onChange={(e) => set({ ...a, category: e.target.value as typeof a.category })}>
          <option value="medication">Medication</option>
          <option value="food">Food</option>
          <option value="environment">Environment</option>
          <option value="biologic">Biologic</option>
        </select>
      </Labeled>
      <Labeled label="Criticality">
        <select
          value={a.criticality ?? ""}
          onChange={(e) => set(put(a, "criticality", e.target.value as NonNullable<typeof a.criticality> | ""))}
        >
          <option value="">Not assessed</option>
          <option value="low">Low</option>
          <option value="high">High</option>
          <option value="unable-to-assess">Unable to assess</option>
        </select>
      </Labeled>
      <Labeled label="Severity">
        <select
          value={a.severity ?? ""}
          onChange={(e) => set(put(a, "severity", e.target.value as NonNullable<typeof a.severity> | ""))}
        >
          <option value="">Not specified</option>
          <option value="mild">Mild</option>
          <option value="moderate">Moderate</option>
          <option value="severe">Severe</option>
        </select>
      </Labeled>
      <Labeled label="Reaction">
        <input value={a.reaction ?? ""} maxLength={1000} onChange={(e) => set(put(a, "reaction", e.target.value))} />
      </Labeled>
    </div>
  );
}

const MED_STATUS_CLINICAL = { active: "active", "not-taking": "active", stopped: "inactive" } as const;

function MedicationFields({ value, onChange }: FieldsProps) {
  // An older entry without details starts from the status its clinical status implies.
  const m: MedicationDetails = value.medication ?? { status: medicationStatus(value), source: "patient-reported" };
  const d = m.dosage ?? {};
  // Clearing the dose drops its unit from the record: keep it for the number typed next.
  const [cleared, setCleared] = useState<{ unit: string; code: string | undefined } | null>(null);
  const unit = d.dose?.unit ?? (cleared && value.medication && cleared.code === value.code?.code ? cleared.unit : "mg");
  const set = (next: MedicationDetails) => {
    const clean = next.status === "stopped" ? next : without(next, "stoppedAt");
    onChange({ ...value, medication: clean as MedicationDetails, clinicalStatus: MED_STATUS_CLINICAL[next.status] });
  };
  const setDosage = (next: typeof d) => set(Object.keys(next).length ? { ...m, dosage: next } : without(m, "dosage"));
  return (
    <div className="stack">
      <div className="structured-row">
        <Labeled label="Status">
          <select
            value={m.status}
            onChange={(e) => set({ ...m, status: e.target.value as MedicationDetails["status"] })}
          >
            <option value="active">Active</option>
            <option value="not-taking">Not taking as prescribed</option>
            <option value="stopped">Stopped</option>
          </select>
        </Labeled>
        <Labeled label="Source">
          <select
            value={m.source}
            onChange={(e) => set({ ...m, source: e.target.value as MedicationDetails["source"] })}
          >
            <option value="prescribed">Prescribed here</option>
            <option value="patient-reported">Patient reported</option>
            <option value="external">Outside prescriber</option>
          </select>
        </Labeled>
        <Labeled label="Prescriber">
          <input
            value={m.prescriber ?? ""}
            maxLength={200}
            onChange={(e) => set(put(m, "prescriber", e.target.value))}
          />
        </Labeled>
      </div>
      <div className="structured-row">
        <Labeled label="Dose">
          <DecimalInput
            value={d.dose?.value}
            onChange={(v) => {
              if (v === undefined) setCleared({ unit, code: value.code?.code });
              setDosage(put(d, "dose", v === undefined ? undefined : { value: v, unit }));
            }}
          />
        </Labeled>
        <Labeled label="Dose unit">
          <select
            value={unit}
            disabled={!d.dose}
            onChange={(e) => d.dose && setDosage({ ...d, dose: { ...d.dose, unit: e.target.value } })}
          >
            {DOSE_UNITS.map((u) => (
              <option key={u} value={u}>
                {unitSymbol(u)}
              </option>
            ))}
          </select>
        </Labeled>
        <CodingSelect label="Route" options={ROUTES} value={d.route} onChange={(c) => setDosage(put(d, "route", c))} />
        <CodingSelect
          label="Frequency"
          options={FREQUENCIES}
          value={d.frequency}
          onChange={(c) => setDosage(put(d, "frequency", c))}
        />
        <label className="enc-inline">
          <input
            type="checkbox"
            checked={d.asNeeded ?? false}
            onChange={(e) => setDosage(put(d, "asNeeded", e.target.checked || undefined))}
          />
          As needed (PRN)
        </label>
      </div>
      <div className="structured-row">
        <DateField label="Started" value={m.startedAt} onChange={(v) => set(put(m, "startedAt", v))} />
        {m.status === "stopped" && (
          <DateField label="Stopped" value={m.stoppedAt} onChange={(v) => set(put(m, "stoppedAt", v))} />
        )}
        {m.status === "not-taking" && (
          <Labeled label="Reason not taking">
            <input
              value={m.statusReason ?? ""}
              maxLength={2000}
              onChange={(e) => set(put(m, "statusReason", e.target.value))}
            />
          </Labeled>
        )}
      </div>
    </div>
  );
}

function CodingSelect({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly Coding[];
  value: Coding | undefined;
  onChange: (c: Coding | undefined) => void;
}) {
  return (
    <Labeled label={label}>
      <select value={value?.code ?? ""} onChange={(e) => onChange(options.find((o) => o.code === e.target.value))}>
        <option value="">—</option>
        {options.map((o) => (
          <option key={o.code} value={o.code}>
            {o.display}
          </option>
        ))}
      </select>
    </Labeled>
  );
}

function ProcedureFields({ value, onChange }: FieldsProps) {
  return (
    <div className="structured-row">
      <DateField
        label="Performed on"
        value={value.effectiveAt}
        onChange={(v) => onChange(put(value, "effectiveAt", v))}
      />
      <Labeled label="Performed by">
        <input
          value={value.performer ?? ""}
          maxLength={200}
          onChange={(e) => onChange(put(value, "performer", e.target.value))}
        />
      </Labeled>
    </div>
  );
}

/** A result row being edited: the observation plus the raw text of its numbers. */
function ResultFields({ value, onChange }: FieldsProps) {
  const rows = value.observations ?? [];
  const setRows = (next: LabObservation[]) =>
    onChange(next.length ? { ...value, observations: next } : without(value, "observations"));
  return (
    <div className="stack">
      <DateField label="Collected" value={value.effectiveAt} onChange={(v) => onChange(put(value, "effectiveAt", v))} />
      {rows.length > 0 && (
        <ul className="observation-rows">
          {rows.map((o, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows are positional and edited in place
            <li key={i}>
              <ObservationRow
                value={o}
                onChange={(next) => setRows(rows.map((x, j) => (j === i ? next : x)))}
                onRemove={() => setRows(rows.filter((_, j) => j !== i))}
              />
            </li>
          ))}
        </ul>
      )}
      <CodePicker
        domain="lab"
        label="Add observation"
        allowUncoded
        onPick={(pick) =>
          setRows([
            ...rows,
            pick.kind === "coded"
              ? {
                  name: pick.concept.display,
                  code: codingOf(pick.concept),
                  valueText: "",
                  ...(pick.concept.unit ? { unit: pick.concept.unit } : {}),
                }
              : { name: pick.text, valueText: "" },
          ])
        }
      />
      {rows.length > 0 && (
        <div className="structured-preview">
          <span className="muted small-text">Preview</span>
          <RecordDetails category="results" content={{ title: "", observations: rows.filter(complete) }} />
        </div>
      )}
    </div>
  );
}

/** An observation the record can carry: exactly one value. Rows still being typed are left out of the preview. */
const complete = (o: LabObservation) =>
  [o.value, o.valueCode, o.valueText || undefined].filter((v) => v !== undefined).length === 1;

export function ObservationRow({
  value,
  onChange,
  onRemove,
}: {
  value: LabObservation;
  onChange: (o: LabObservation) => void;
  onRemove: () => void;
}) {
  const range = value.referenceRange ?? {};
  const setRange = (next: typeof range) =>
    onChange(Object.keys(next).length ? { ...value, referenceRange: next } : without(value, "referenceRange"));
  // Like DecimalInput: keep the typed text (`5.0`, `4,`) while it still means the stored value.
  const [raw, setRaw] = useState("");
  const stored = value.value !== undefined ? String(value.value) : (value.valueText ?? "");
  const rawMeansStored =
    value.value !== undefined ? parseDecimal(raw) === value.value : raw === (value.valueText ?? "");
  const shownValue = raw !== "" && rawMeansStored ? raw : stored;
  return (
    <fieldset className="structured-row observation-row">
      <legend className="observation-name">
        {value.name} {value.code ? <CodeTag code={value.code} /> : <span className="badge warn">Uncoded</span>}
      </legend>
      <Labeled label="Value">
        <input
          value={shownValue}
          maxLength={500}
          onChange={(e) => {
            const typed = e.target.value;
            setRaw(typed);
            const n = /^-?\d+([.,]\d+)?$/.test(typed.trim()) ? parseDecimal(typed) : undefined;
            const base = without(without(without(value, "value"), "valueText"), "valueCode");
            onChange(n !== undefined ? { ...base, value: n } : { ...base, valueText: typed });
          }}
          onBlur={() => setRaw("")}
        />
      </Labeled>
      <Labeled label="Unit">
        <input
          value={value.unit ?? ""}
          maxLength={50}
          onChange={(e) => onChange(put(value, "unit", e.target.value.trim()))}
        />
      </Labeled>
      <Labeled label="Range low">
        <DecimalInput value={range.low} onChange={(n) => setRange(put(range, "low", n))} />
      </Labeled>
      <Labeled label="Range high">
        <DecimalInput value={range.high} onChange={(n) => setRange(put(range, "high", n))} />
      </Labeled>
      <button type="button" className="small" onClick={onRemove} aria-label={`Remove ${value.name}`}>
        Remove
      </button>
    </fieldset>
  );
}

function ImagingFields({ value, onChange }: FieldsProps) {
  const study = value.imaging;
  const fallback = MODALITIES[0] as Coding;
  const set = (next: Partial<NonNullable<Structured["imaging"]>>) =>
    onChange({ ...value, imaging: { modality: study?.modality ?? fallback, ...study, ...next } });
  return (
    <div className="structured-row">
      <Labeled label="Modality">
        <select
          value={study?.modality.code ?? ""}
          onChange={(e) => {
            const modality = MODALITIES.find((m) => m.code === e.target.value);
            if (modality) set({ modality });
            else onChange(without(value, "imaging"));
          }}
        >
          <option value="">—</option>
          {MODALITIES.map((m) => (
            <option key={m.code} value={m.code}>
              {m.display}
            </option>
          ))}
        </select>
      </Labeled>
      {study && (
        <>
          <Labeled label="Body site">
            <input
              value={study.bodySite ?? ""}
              maxLength={200}
              onChange={(e) => onChange({ ...value, imaging: put(study, "bodySite", e.target.value) })}
            />
          </Labeled>
          <Labeled label="Report status">
            <select
              value={study.reportStatus ?? ""}
              onChange={(e) =>
                onChange({
                  ...value,
                  imaging: put(study, "reportStatus", e.target.value as NonNullable<typeof study.reportStatus> | ""),
                })
              }
            >
              <option value="">—</option>
              <option value="preliminary">Preliminary</option>
              <option value="final">Final</option>
              <option value="amended">Amended</option>
            </select>
          </Labeled>
        </>
      )}
      <DateField
        label="Study date"
        value={value.effectiveAt}
        onChange={(v) => onChange(put(value, "effectiveAt", v))}
      />
    </div>
  );
}
