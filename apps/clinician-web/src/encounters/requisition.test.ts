import type { LabRequisition } from "@glanis/api-contract";
import { describe, expect, it } from "vite-plus/test";
import { requisitionDocument } from "./requisition";

const requisition: LabRequisition = {
  orderId: "order-1",
  issuedAt: "2026-06-02T14:30:00.000Z",
  clinic: "Harbor <Family> Clinic",
  laboratory: "Tidewater & Sons",
  patient: { displayName: 'Ana "Ann" <script>', birthDate: "1980-04-02", mrn: "DEMO-7" },
  test: { title: "Potassium", code: { system: "http://loinc.org", code: "2823-3" } },
  instructions: "Fasting",
  diagnoses: [
    { title: "Hypertension", code: { system: "icd-10", code: "I10" } },
    { title: "Polydipsia", code: { system: "icd-10", code: "R63.1" } },
  ],
  labels: ["genetic"],
  authorizedBy: "Dr. One",
  authorizedAt: "2026-06-02T14:20:00.000Z",
  owner: "Nurse Two",
  expectedBy: "2026-06-05",
};
const rows = (html: string) =>
  [...html.matchAll(/<th scope="row">([^<]*)<\/th><td>([^<]*)<\/td>/g)].map((m) => [m[1], m[2]]);

describe("requisitionDocument", () => {
  it("prints what Glanis knows, and a labelled blank for what it does not", () => {
    expect(rows(requisitionDocument(requisition, "America/New_York"))).toEqual([
      ["Order number", "order-1"],
      ["Issued", "June 2, 2026 at 10:30 AM EDT"],
      ["Clinic", "Harbor &#60;Family&#62; Clinic"],
      ["Laboratory", "Tidewater &#38; Sons"],
      ["Patient", "Ana &#34;Ann&#34; &#60;script&#62;"],
      ["Date of birth", "April 2, 1980"],
      ["Medical record number", "DEMO-7"],
      ["Test", "Potassium"],
      ["Test code", "2823-3 (http://loinc.org)"],
      ["Instructions", "Fasting"],
      ["Diagnoses", "Hypertension, I10 (icd-10)\nPolydipsia, R63.1 (icd-10)"],
      ["Sensitivity", "Genetic"],
      ["Requesting clinician", "Dr. One"],
      ["Authorized", "June 2, 2026 at 10:20 AM EDT"],
      ["Result follow-up", "Nurse Two"],
      ["Result expected by", "June 5, 2026"],
      ["Patient sex", ""],
      ["Requesting clinician address", ""],
      ["Requesting clinician contact", ""],
      ["Contact for critical results", ""],
      ["Specimen source", ""],
      ["Collection date", ""],
      ["Collection time", ""],
    ]);
  });

  it("leaves out the laboratory and the sensitivity when there are none", () => {
    const labels = rows(requisitionDocument({ ...requisition, laboratory: null, labels: [] })).map(([label]) => label);
    expect(labels).not.toContain("Laboratory");
    expect(labels).not.toContain("Sensitivity");
  });
});
