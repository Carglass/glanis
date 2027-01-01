import type { LabRequisition } from "@glanis/api-contract";
import { LABEL_DISPLAY_NAMES } from "@glanis/domain";
import { type PluralMessage, translator } from "../i18n/messages";

/**
 * The printed laboratory requisition: what Glanis knows, then labelled blanks for what it does not store.
 * A second locale adds a catalog here, as in `messages.ts`. Dates follow the document's language.
 */
const LOCALE = "en";
const en = {
  title: "Laboratory requisition",
  order: "Order number",
  issued: "Issued",
  clinic: "Clinic",
  laboratory: "Laboratory",
  patient: "Patient",
  birthDate: "Date of birth",
  mrn: "Medical record number",
  test: "Test",
  testCode: "Test code",
  instructions: "Instructions",
  diagnoses: "Diagnoses",
  sensitivity: "Sensitivity",
  authorizedBy: "Requesting clinician",
  authorizedAt: "Authorized",
  owner: "Result follow-up",
  expectedBy: "Result expected by",
  "blanks.heading": "To fill in by hand",
  "blanks.hint": "Glanis does not store these details.",
  "blank.sex": "Patient sex",
  "blank.clinicianAddress": "Requesting clinician address",
  "blank.clinicianContact": "Requesting clinician contact",
  "blank.criticalContact": "Contact for critical results",
  "blank.specimenSource": "Specimen source",
  "blank.collectionDate": "Collection date",
  "blank.collectionTime": "Collection time",
} as const satisfies Record<string, string | PluralMessage>;
type Key = keyof typeof en;

const BLANKS = [
  "blank.sex",
  "blank.clinicianAddress",
  "blank.clinicianContact",
  "blank.criticalContact",
  "blank.specimenSource",
  "blank.collectionDate",
  "blank.collectionTime",
] as const satisfies readonly Key[];

// TODO: print on A4 where the clinic uses it. Glanis does not know a clinic's country yet.
const STYLE = `
@page { size: letter; margin: 0.75in }
body { font: 11pt/1.4 sans-serif; color: #000 }
h1 { font-size: 16pt }
h2 { font-size: 12pt; margin: 18pt 0 0 }
table { width: 100%; border-collapse: collapse }
tr { break-inside: avoid }
th, td { padding: 4pt 0; text-align: left; vertical-align: top; overflow-wrap: anywhere; white-space: pre-line }
th { width: 35% }
.blank td { height: 18pt; border-bottom: 1px solid #000 }`;

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** The requisition as a whole HTML document. Times are in `timeZone`, or else the computer's. */
export function requisitionDocument(r: LabRequisition, timeZone?: string): string {
  const t = translator<Key>(en, LOCALE);
  const calendarDate = new Intl.DateTimeFormat(LOCALE, { dateStyle: "long", timeZone: "UTC" });
  const date = (iso: string) => calendarDate.format(new Date(iso));
  const instant = new Intl.DateTimeFormat(LOCALE, {
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
    ...(timeZone ? { timeZone } : {}),
  });
  const time = (iso: string) => instant.format(new Date(iso));
  const code = (c: { readonly system: string; readonly code: string }) => `${c.code} (${c.system})`;
  const known: [Key, string][] = [
    ["order", r.orderId],
    ["issued", time(r.issuedAt)],
    ["clinic", r.clinic],
    ...(r.laboratory ? [["laboratory", r.laboratory] satisfies [Key, string]] : []),
    ["patient", r.patient.displayName],
    ["birthDate", date(r.patient.birthDate)],
    ["mrn", r.patient.mrn],
    ["test", r.test.title],
    ["testCode", code(r.test.code)],
    ["instructions", r.instructions],
    ["diagnoses", r.diagnoses.map((d) => `${d.title}, ${code(d.code)}`).join("\n")],
    ...(r.labels.length > 0
      ? [["sensitivity", r.labels.map((l) => LABEL_DISPLAY_NAMES[l]).join(", ")] satisfies [Key, string]]
      : []),
    ["authorizedBy", r.authorizedBy],
    ["authorizedAt", time(r.authorizedAt)],
    ["owner", r.owner],
    ["expectedBy", date(r.expectedBy)],
  ];
  const row = (key: Key, value: string) => `<th scope="row">${escape(t(key))}</th><td>${escape(value)}</td>`;
  return `<!doctype html>
<html lang="${LOCALE}">
<head><meta charset="utf-8"><title>${escape(t("title"))}</title><style>${STYLE}</style></head>
<body>
<h1>${escape(t("title"))}</h1>
<table>
${known.map(([key, value]) => `<tr>${row(key, value)}</tr>`).join("\n")}
</table>
<h2>${escape(t("blanks.heading"))}</h2>
<p>${escape(t("blanks.hint"))}</p>
<table>
${BLANKS.map((key) => `<tr class="blank">${row(key, "")}</tr>`).join("\n")}
</table>
</body>
</html>
`;
}
