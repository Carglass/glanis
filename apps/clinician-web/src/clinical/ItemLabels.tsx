import { CLINICIAN_LABELS, type ClinicianLabel, type Coding, unappliedSuggestions } from "@glanis/domain";
import { useI18n } from "../i18n/context";

/**
 * One entry's sensitivity labels at sign-off: chosen labels, a picker for more, and the labels its
 * codes suggest. A suggestion is offered for the clinician to accept; it never applies itself.
 */
export function ItemLabels({
  name,
  codings,
  value,
  onChange,
  disabled,
}: {
  /** The entry's name, for accessible control names. */
  name: string;
  codings: readonly (Coding | undefined)[];
  value: readonly ClinicianLabel[];
  onChange: (labels: ClinicianLabel[]) => void;
  disabled?: boolean;
}) {
  const { label } = useI18n();
  const suggestions = unappliedSuggestions(codings, value);
  const add = (l: ClinicianLabel) => onChange([...new Set([...value, l])].sort());
  return (
    <div className="item-labels">
      {value.map((l) => (
        <span key={l} className="badge warn">
          {label(l)}{" "}
          <button
            type="button"
            className="link"
            aria-label={`Remove ${label(l)} from ${name}`}
            disabled={disabled}
            onClick={() => onChange(value.filter((x) => x !== l))}
          >
            ×
          </button>
        </span>
      ))}
      {[...new Set(suggestions.map((s) => s.label))].map((l) => (
        <button
          key={`suggest-${l}`}
          type="button"
          className="small suggestion"
          disabled={disabled}
          title={`Suggested by ${suggestions
            .filter((s) => s.label === l)
            .map((s) => s.coding.code)
            .join(", ")}`}
          onClick={() => add(l)}
        >
          + {label(l)} <span className="muted">suggested</span>
        </button>
      ))}
      <select
        className="label-add"
        aria-label={`Add a sensitivity label to ${name}`}
        value=""
        disabled={disabled}
        onChange={(e) => {
          if (e.target.value) add(e.target.value as ClinicianLabel);
        }}
      >
        <option value="">Label…</option>
        {CLINICIAN_LABELS.filter((l) => !value.includes(l)).map((l) => (
          <option key={l} value={l}>
            {label(l)}
          </option>
        ))}
      </select>
    </div>
  );
}

/** Suggestions for a whole set of codes that the chosen labels do not yet cover. */
export function LabelSuggestions({
  codings,
  value,
  onApply,
  disabled,
}: {
  codings: readonly (Coding | undefined)[];
  value: readonly ClinicianLabel[];
  onApply: (label: ClinicianLabel) => void;
  disabled?: boolean;
}) {
  const { label } = useI18n();
  const suggestions = unappliedSuggestions(codings, value);
  if (suggestions.length === 0) return null;
  return (
    <p className="label-suggestions" role="status">
      <span className="muted">Codes suggest:</span>{" "}
      {[...new Set(suggestions.map((s) => s.label))].map((l) => (
        <button key={l} type="button" className="small suggestion" disabled={disabled} onClick={() => onApply(l)}>
          + {label(l)}{" "}
          <span className="muted">
            (
            {suggestions
              .filter((s) => s.label === l)
              .map((s) => s.coding.display ?? s.coding.code)
              .join(", ")}
            )
          </span>
        </button>
      ))}
    </p>
  );
}
