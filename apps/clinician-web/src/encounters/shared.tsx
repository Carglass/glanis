import { Link } from "@tanstack/react-router";
import { cloneElement, type KeyboardEvent, type ReactElement, useId, useSyncExternalStore } from "react";
import { CodeTag } from "../clinical/RecordDetails";
import { useSignedIn } from "../session/session";
import "./encounters.css";
import type { ClinicalSummary, EncounterStatus } from "@glanis/api-contract";
import type { Coding } from "@glanis/domain";
import type { DocAutosaver } from "./doc-autosaver";
import { useEncounterText } from "./messages";
import { capabilitiesFor } from "./model";

/**
 * The signed-in user's encounter registry and capabilities. The registry is the session's
 * (`WorkspaceStore.encounters`), so locking, unlocking and signing out reach it.
 */
export function useEncounterEnv() {
  const { session, workspace } = useSignedIn();
  return { docs: workspace.encounters, caps: capabilitiesFor(session.clinician.role), me: session.clinician };
}

export function StatusBadge({ status }: { status: EncounterStatus }) {
  const { et } = useEncounterText();
  return <span className={`enc-status s-${status}`}>{et(`status.${status}`)}</span>;
}

/** Whoever reviews or relies on allergies must know that other clinics' records list some too. */
export function SharedAllergies({ summary }: { summary: ClinicalSummary | undefined }) {
  const { et } = useEncounterText();
  if (!summary?.sharedAllergies) return null;
  return (
    <p className="notice">
      {et("overview.sharedAllergies")}{" "}
      <Link to="/patients/$subject" params={{ subject: summary.subject }} search={{ section: "sharing" }}>
        {et("overview.openShared")}
      </Link>
    </p>
  );
}

/** In place of a list the chart was to fill: one that could not be read must not pass for an empty one. */
export function ChartNote({ failed, onRetry }: { failed: boolean; onRetry?: () => void }) {
  const { et } = useEncounterText();
  if (!failed) return <p className="muted">{et("overview.loading")}</p>;
  return (
    <p className="error">
      {et("overview.failed")}{" "}
      {onRetry && (
        <button type="button" className="small" onClick={onRetry}>
          {et("overview.retry")}
        </button>
      )}
    </p>
  );
}

/** Autosave state, with the actions each state offers (retry, resolve a conflict). */
export function SaveIndicator<T>({ saver }: { saver: DocAutosaver<T> }) {
  const state = useSyncExternalStore(saver.subscribe, saver.getState);
  const { et, time } = useEncounterText();
  const at = state.status === "offline" ? state.retryAt : state.savedAt;
  const text = et(`save.${state.status}`, { time: at === null ? "" : time(at), error: state.error ?? "" });
  const tone =
    state.status === "offline" || state.status === "held" || state.status === "conflict"
      ? "warn"
      : state.status === "error" || state.status === "closed"
        ? "bad"
        : "";
  return (
    <div className={`enc-save ${tone}`} role="status" aria-live="polite">
      <span>{text}</span>
      {(state.status === "offline" || state.status === "error") && (
        <button type="button" className="small" onClick={() => saver.retryNow()}>
          {et("save.retry")}
        </button>
      )}
      {state.status === "conflict" && (
        <>
          <button type="button" className="small" onClick={() => saver.takeTheirs()}>
            {et("save.theirs")}
          </button>
          <button type="button" className="small primary" onClick={() => saver.keepMine()}>
            {et("save.mine")}
          </button>
        </>
      )}
    </div>
  );
}

/** Runs `add` on Enter instead of submitting. */
export const onEnter = (add: () => void) => (e: KeyboardEvent) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  add();
};

/** What an add form is for: the picked entry, coded or not. */
export function PickedTitle({ entry }: { entry: { readonly title: string; readonly code?: Coding } }) {
  return (
    <p>
      <strong>{entry.title}</strong> <CodeTag code={entry.code} />
    </p>
  );
}

/** A labelled control with an optional hint and error, wired for assistive technology. */
export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string | null;
  children: ReactElement<{ id?: string; "aria-describedby"?: string | undefined }>;
}) {
  const id = useId();
  const described = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined;
  return (
    <div className="enc-field">
      <label className="enc-label" htmlFor={id}>
        {label}
      </label>
      {cloneElement(children, { id, "aria-describedby": described })}
      {hint && (
        <span id={`${id}-hint`} className="muted small-text">
          {hint}
        </span>
      )}
      {error && (
        <span id={`${id}-error`} className="error small-text">
          {error}
        </span>
      )}
    </div>
  );
}

/** One choice among a few, as touch-sized segments (native radios, so keyboard and screen readers work). */
export function Segmented<V extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly { readonly value: V; readonly label: string; readonly disabled?: boolean }[];
  value: V | undefined;
  onChange: (value: V) => void;
}) {
  const name = useId();
  return (
    <fieldset className="enc-seg">
      <legend className="enc-sr">{label}</legend>
      {options.map((o) => (
        <label key={o.value} className={value === o.value ? `on ${o.value}` : ""}>
          <input
            type="radio"
            name={name}
            checked={value === o.value}
            disabled={o.disabled}
            onChange={() => onChange(o.value)}
          />
          {o.label}
        </label>
      ))}
    </fieldset>
  );
}

/** Stable keys for user-made lists that may repeat a value: the value plus its occurrence number. */
export function occurrenceKeys<T>(items: readonly T[], keyOf: (item: T) => string): string[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = keyOf(item);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return `${base}#${n}`;
  });
}

/** A staged change whose chart entry is gone: it can only be removed. */
export function StaleLine({ title, onRemove }: { title: string; onRemove: () => void }) {
  const { et } = useEncounterText();
  return (
    <li>
      <span className="enc-line-title">{title}</span>
      <span className="badge warn">{et("doc.staleEntry")}</span>
      <button type="button" className="small" onClick={onRemove}>
        {et("doc.dx.remove")}
      </button>
    </li>
  );
}
