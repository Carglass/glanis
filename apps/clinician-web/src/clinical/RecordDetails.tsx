import type { ResultReview } from "@glanis/api-contract";
import {
  type CategoryId,
  type Coding,
  codeSystemName,
  describeAllergy,
  describeDosage,
  describeObservation,
  type ExternalAuthor,
  formatMeasurement,
  interpretationOf,
  isUncoded,
  medicationStatus,
  type RecordContent,
} from "@glanis/domain";
import { useI18n } from "../i18n/context";
import { useUnits } from "./settings";

const SOURCES: Record<NonNullable<RecordContent["medication"]>["source"], string> = {
  prescribed: "Prescribed here",
  "patient-reported": "Patient reported",
  external: "Outside prescriber",
};

/** A coding as `ICD-10-CM F32.9`, or an Uncoded badge. */
export function CodeTag({ code }: { code: Coding | undefined }) {
  if (!code) return <span className="badge warn">Uncoded</span>;
  return (
    <code className="code-tag" title={code.system}>
      {codeSystemName(code.system)} {code.code}
    </code>
  );
}

/** Who reported an entry that nobody at the clinic wrote or signed, and which physician here reviewed this version. */
export function ReportedBy({ author, review }: { author: ExternalAuthor; review?: ResultReview | undefined }) {
  const { t, dateTime } = useI18n();
  const reviewed = review?.reviewed;
  return (
    <p className="small-text">
      {reviewed ? (
        <span className="badge ok">
          {t("record.reviewed", { name: reviewed.by.displayName, time: dateTime(reviewed.at) })}
        </span>
      ) : (
        <span className={review?.open ? "badge warn" : "badge"}>{t("record.unreviewed")}</span>
      )}{" "}
      {review?.reason === "cancelled" && author.status !== "cancelled" && (
        <>
          <span className="badge warn">{t("review.reason.cancelled")}</span>{" "}
        </>
      )}
      {author.status !== "final" && <span className="badge warn">{t(`record.report.${author.status}`)}</span>}{" "}
      {t("record.reportedBy", {
        author: [author.organization, author.responsible].filter(Boolean).join(", "),
        source: author.source.name,
      })}
    </p>
  );
}

/** A clinical date as entered: a calendar date, or a date-time in the viewer's time zone. */
function useClinicalDate() {
  const { date, dateTime } = useI18n();
  return (value: string) =>
    Number.isNaN(Date.parse(value)) ? value : /^\d{4}-\d{2}-\d{2}$/.test(value) ? date(value) : dateTime(value);
}

/**
 * The structured facts of one record, under its title: its code (or an explicit uncoded mark),
 * status and dates, dosage, reaction, observations with flags, imaging metadata or measurements in
 * the clinic's unit system.
 */
export function RecordDetails({ category, content: c }: { category: CategoryId | string; content: RecordContent }) {
  const units = useUnits();
  const when = useClinicalDate();
  const facts: string[] = [];
  if (category === "conditions") {
    if (c.onsetAt) facts.push(`Onset ${when(c.onsetAt)}`);
    if (c.resolvedAt) facts.push(`Resolved ${when(c.resolvedAt)}`);
  }
  if (category === "medications" && c.medication) {
    const m = c.medication;
    facts.push(SOURCES[m.source] + (m.prescriber ? ` · ${m.prescriber}` : ""));
    if (m.startedAt) facts.push(`Since ${when(m.startedAt)}`);
    if (m.stoppedAt) facts.push(`Stopped ${when(m.stoppedAt)}`);
  }
  if (category === "procedures") {
    if (c.performer) facts.push(`By ${c.performer}`);
    if (c.effectiveAt) facts.push(when(c.effectiveAt));
  }
  if (category === "imaging" && c.imaging) {
    const i = c.imaging;
    facts.push([i.modality.display ?? i.modality.code, i.bodySite, i.reportStatus].filter(Boolean).join(" · "));
    if (c.effectiveAt) facts.push(when(c.effectiveAt));
  }
  if (category === "results" && c.effectiveAt) facts.push(`Collected ${when(c.effectiveAt)}`);
  const status = category === "medications" ? medicationStatus(c) : undefined;
  const dosage = category === "medications" ? describeDosage(c) : "";
  const allergy = category === "allergies" ? describeAllergy(c) : "";
  return (
    <div className="record-details">
      <div className="record-tags">
        {c.code ? (
          <CodeTag code={c.code} />
        ) : (
          isUncoded(category as CategoryId, c) && <span className="badge warn">Uncoded</span>
        )}
        {status === "not-taking" && <span className="badge warn">Not taking as prescribed</span>}
        {status === "stopped" && <span className="badge">Stopped</span>}
        {c.allergy?.criticality === "high" && <span className="badge warn">High criticality</span>}
      </div>
      {dosage && <p>{dosage}</p>}
      {allergy && <p>{allergy}</p>}
      {c.medication?.statusReason && <p className="muted">{c.medication.statusReason}</p>}
      {c.observations && c.observations.length > 0 && (
        <ul className="observations">
          {c.observations.map((o, i) => {
            const flag = interpretationOf(o);
            return (
              // oxlint-disable-next-line react/no-array-index-key -- observations are immutable signed content
              <li key={i} className={flag && flag !== "normal" ? "flagged" : undefined}>
                {describeObservation(o)}
              </li>
            );
          })}
        </ul>
      )}
      {c.components && c.components.length > 0 && (
        <p>
          {c.components
            .map((x) => `${x.code.display ?? x.code.code} ${formatMeasurement(x.value, x.unit, units)}`)
            .join(", ")}
        </p>
      )}
      {facts.length > 0 && <p className="muted small-text">{facts.join(" · ")}</p>}
    </div>
  );
}
