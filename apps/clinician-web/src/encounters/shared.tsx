import { cloneElement, type ReactElement, useId } from "react";
import { useSignedIn } from "../session/session";
import "./encounters.css";
import type { DocState } from "./doc-autosaver";
import { useEncounterText } from "./messages";
import { capabilitiesFor, type EncounterCapabilities } from "./model";
import type { EncounterStatus } from "./wire";

/**
 * The signed-in user's encounter registry and capabilities. The registry is the session's
 * (`WorkspaceStore.encounters`), so locking, unlocking and signing out reach it.
 */
export function useEncounterEnv(override?: EncounterCapabilities) {
  const { session, workspace } = useSignedIn();
  const docs = workspace.encounters;
  if (!docs) throw new Error("Encounter registry missing from signed-in workspace");
  return { docs, caps: override ?? capabilitiesFor(session.clinician.role), me: session.clinician };
}

export function StatusBadge({ status }: { status: EncounterStatus }) {
  const { et } = useEncounterText();
  return <span className={`enc-status s-${status}`}>{et(`status.${status}`)}</span>;
}

const STEPS: readonly EncounterStatus[] = ["arrived", "roomed", "in_progress", "signed"];

/** `arrived → roomed → in progress → signed`, with the current step marked. */
export function Lifecycle({ status }: { status: EncounterStatus }) {
  const { et } = useEncounterText();
  if (status === "cancelled") return <StatusBadge status={status} />;
  const at = STEPS.indexOf(status);
  return (
    <ol className="enc-steps" aria-label={et("enc.lifecycle")}>
      {STEPS.map((s, i) => (
        <li
          key={s}
          className={i < at ? "done" : i === at ? "current" : ""}
          aria-current={i === at ? "step" : undefined}
        >
          {et(`status.${s}`)}
        </li>
      ))}
    </ol>
  );
}

/** Autosave state, with the actions each state offers (retry, resolve a conflict). */
export function SaveIndicator<T>({
  state,
  onRetry,
  onTheirs,
  onMine,
}: {
  state: DocState<T>;
  onRetry: () => void;
  onTheirs: () => void;
  onMine: () => void;
}) {
  const { et, time } = useEncounterText();
  const text = (() => {
    switch (state.status) {
      case "idle":
        return et("save.idle");
      case "saved":
        return et("save.saved", { time: state.savedAt === null ? "" : time(state.savedAt) });
      case "dirty":
        return et("save.dirty");
      case "saving":
        return et("save.saving");
      case "offline":
        return et("save.offline", { time: state.retryAt === null ? "" : time(state.retryAt) });
      case "held":
        return et("save.held");
      case "conflict":
        return et("save.conflict");
      case "closed":
        return et("save.closed");
      case "error":
        return et("save.error", { error: state.error ?? "" });
    }
  })();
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
        <button type="button" className="small" onClick={onRetry}>
          {et("save.retry")}
        </button>
      )}
      {state.status === "conflict" && (
        <>
          <button type="button" className="small" onClick={onTheirs}>
            {et("save.theirs")}
          </button>
          <button type="button" className="small primary" onClick={onMine}>
            {et("save.mine")}
          </button>
        </>
      )}
    </div>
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
