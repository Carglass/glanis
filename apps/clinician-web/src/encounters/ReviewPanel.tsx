import type { NoteTemplate } from "@glanis/api-contract";
import { useI18n } from "../i18n/context";
import { useEncounterText } from "./messages";
import type { PendingOutput } from "./model";
import { occurrenceKeys } from "./shared";

const SIMPLE = [
  "chief-complaint",
  "diagnosis",
  "template",
  "rooming",
  "documentation",
  "allergy-review",
  "order",
  "lab-order-draft",
  "note-too-long",
  "duplicate-record-update",
  "invalid-record",
  "vitals-unparsed",
] as const;

/**
 * Pre-sign review: what still blocks signing (the node's own `missing` keys, computed locally and
 * replaced by the node's answer after a refused sign), and what signing will publish.
 */
export function ReviewPanel({
  missing,
  outputs,
  template,
  canSign,
  busy,
  signing,
  onSign,
}: {
  missing: readonly string[];
  outputs: readonly PendingOutput[];
  template: NoteTemplate | undefined;
  canSign: boolean;
  busy: boolean;
  signing: boolean;
  onSign: () => void;
}) {
  const { et } = useEncounterText();
  const { category, label: labelName } = useI18n();
  const keys = occurrenceKeys(outputs, (o) => `${o.category}:${o.display}`);
  const label = (key: string): string => {
    if (key.startsWith("section:")) {
      const k = key.slice("section:".length);
      return et("review.missing.section", { name: template?.sections.find((s) => s.key === k)?.title ?? k });
    }
    const simple = SIMPLE.find((k) => k === key);
    if (simple) return et(`review.missing.${simple}`);
    // `<what>:<recordId>`: a staged change names a chart entry that is no longer current.
    const colon = key.indexOf(":");
    return colon > 0 ? et("review.missing.stale", { what: key.slice(0, colon) }) : key;
  };
  return (
    <div className="stack-lg">
      <section className="card">
        <h2>{et("review.heading")}</h2>
        {missing.length === 0 ? (
          <p className="enc-ok">{et("review.ready")}</p>
        ) : (
          <>
            <h3>{et("review.missing")}</h3>
            <ul className="enc-missing">
              {missing.map((m) => (
                <li key={m}>{label(m)}</li>
              ))}
            </ul>
          </>
        )}
      </section>
      <section className="card">
        <h3>{et("review.publishes")}</h3>
        <ul className="enc-outputs">
          {outputs.map((o, i) => (
            <li key={keys[i]}>
              <span className="cat">{category(o.category)}</span> {o.display}
              {o.labels?.map((l) => (
                <span key={l} className="badge warn">
                  {labelName(l)}
                </span>
              ))}
            </li>
          ))}
        </ul>
        <p className="muted small-text">{et("review.lock")}</p>
        {canSign && (
          <div className="compose-foot">
            <span />
            <button type="button" className="primary" disabled={busy || missing.length > 0} onClick={onSign}>
              {signing ? et("action.signing") : et("action.sign")}
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
