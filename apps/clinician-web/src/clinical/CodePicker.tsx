import type { Concept } from "@glanis/api-contract";
import { codeSystemName, type TerminologyDomain } from "@glanis/domain";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { call } from "../api/runtime";

export type CodePick =
  | { readonly kind: "coded"; readonly concept: Concept }
  | { readonly kind: "uncoded"; readonly text: string };

const MIN_QUERY = 2;

/**
 * Coded entry: type to search the clinic's terminology, pick a concept with the mouse or the arrow
 * keys and Enter. Where an uncoded entry is allowed, the last option records the typed text as
 * explicitly uncoded; it is never the default.
 */
export function CodePicker({
  domain,
  label,
  onPick,
  allowUncoded,
}: {
  domain: TerminologyDomain;
  label: string;
  onPick: (pick: CodePick) => void;
  allowUncoded: boolean;
}) {
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  // Never deferred or debounced: Enter would then pick an option found for earlier text.
  const query = text.trim();
  const listId = useId();
  const search = useQuery({
    queryKey: ["terminology", domain, query],
    queryFn: async () =>
      (await call((api) => api.terminology.search({ params: { domain }, query: { q: query } }))).concepts,
    enabled: query.length >= MIN_QUERY,
    staleTime: 5 * 60_000,
  });
  const concepts = query.length >= MIN_QUERY ? (search.data ?? []) : [];
  const options: CodePick[] = [
    ...concepts.map((concept) => ({ kind: "coded" as const, concept })),
    ...(allowUncoded && query.length > 0 ? [{ kind: "uncoded" as const, text: query }] : []),
  ];
  const choose = (pick: CodePick | undefined) => {
    if (!pick) return;
    onPick(pick);
    setText("");
    setOpen(false);
  };
  const expanded = open && query.length > 0;
  return (
    <div className="code-picker">
      <label className="enc-field">
        <span className="enc-label">{label}</span>
        <input
          role="combobox"
          aria-expanded={expanded}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={expanded && options[active] ? `${listId}-${active}` : undefined}
          autoComplete="off"
          value={text}
          maxLength={100}
          onChange={(e) => {
            setText(e.target.value);
            setActive(0);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setOpen(true);
              setActive((i) => Math.min(i + 1, options.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((i) => Math.max(i - 1, 0));
            } else if (e.key === "Enter" && expanded && !e.nativeEvent.isComposing) {
              e.preventDefault();
              const pick = options[active];
              // Uncoded is a choice made after seeing the matches (or a failed search), not a default for a fast Enter.
              if (pick?.kind === "uncoded" && query.length >= MIN_QUERY && search.isPending) return;
              choose(pick);
            } else if (e.key === "Escape") setOpen(false);
          }}
        />
      </label>
      {expanded && (
        <div className="code-options">
          {query.length >= MIN_QUERY && search.isPending && <p className="muted">Searching…</p>}
          {query.length >= MIN_QUERY && search.isSuccess && concepts.length === 0 && (
            <p className="muted">No coded match.</p>
          )}
          <div id={listId} role="listbox" aria-label={label}>
            {options.map((o, i) => (
              <div
                key={o.kind === "coded" ? `${o.concept.system}|${o.concept.code}` : "uncoded"}
                id={`${listId}-${i}`}
                role="option"
                tabIndex={-1}
                aria-selected={i === active}
                className={i === active ? "active" : undefined}
                // Picked on mousedown, before the input's blur closes the list.
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(o);
                }}
                onMouseEnter={() => setActive(i)}
              >
                {o.kind === "coded" ? (
                  <>
                    <span>{o.concept.display}</span>{" "}
                    <span className="muted small-text">
                      {codeSystemName(o.concept.system)} {o.concept.code}
                    </span>
                  </>
                ) : (
                  <span>
                    Record “{o.text}” as <span className="badge warn">Uncoded</span>
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** A picked concept as a stored `Coding`. */
export const codingOf = (c: Concept) => ({ system: c.system, code: c.code, display: c.display });

/** The title, and the code when there is one, of an entry started from a pick. */
export const pickedEntry = (pick: CodePick) =>
  pick.kind === "coded" ? { title: pick.concept.display, code: codingOf(pick.concept) } : { title: pick.text };
