/**
 * The simulated laboratory's end of its connection to Harbor. All of it is fictional. It writes reports and
 * delivers them with the credential the clinic gave its exchange, like any registered report source.
 */
import type { ExternalReport } from "@glanis/api-contract";

export const EXCHANGE = "Bayside Lab Exchange (demo)";
export const LABORATORY = "Tidewater Reference Laboratory (demo)";

export const kidneyPanel = (
  patient: ExternalReport["patient"],
  values: { readonly potassium: number; readonly creatinine: number },
  { reportId, issuedAt }: Pick<ExternalReport, "reportId" | "issuedAt">,
): ExternalReport => ({
  reportId,
  status: "final",
  author: { organization: LABORATORY, responsible: "Dr. Noor Halvorsen (demo)" },
  patient,
  issuedAt,
  sensitivity: [],
  result: {
    title: "Basic metabolic panel",
    code: { system: "http://loinc.org", code: "24320-4", display: "Basic metabolic panel" },
    effectiveAt: issuedAt,
    observations: [
      {
        name: "Potassium",
        code: { system: "http://loinc.org", code: "2823-3" },
        value: values.potassium,
        unit: "mmol/L",
        referenceRange: { low: 3.5, high: 5.1 },
        interpretation: "normal",
      },
      {
        name: "Creatinine",
        code: { system: "http://loinc.org", code: "2160-0" },
        value: values.creatinine,
        unit: "mg/dL",
        referenceRange: { low: 0.6, high: 1.2 },
        interpretation: "high",
      },
    ],
  },
});
