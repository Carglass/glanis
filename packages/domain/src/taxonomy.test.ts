import { describe, expect, it } from "vite-plus/test";
import { LABEL_SECURITY_CODINGS, SENSITIVITY_LABELS, securityCodings } from "./index";

const actCode = (code: string, display: string) => ({
  system: "http://terminology.hl7.org/CodeSystem/v3-ActCode",
  code,
  display,
});
const confidentiality = (code: string, display: string) => ({
  system: "http://terminology.hl7.org/CodeSystem/v3-Confidentiality",
  code,
  display,
});

describe("HL7 security labels", () => {
  it("maps every label to its verified HL7 code", () => {
    expect(Object.keys(LABEL_SECURITY_CODINGS).sort()).toEqual([...SENSITIVITY_LABELS].sort());
    expect(LABEL_SECURITY_CODINGS).toEqual({
      "mental-health": [actCode("MH", "mental health information sensitivity")],
      "sexual-reproductive-health": [actCode("SEX", "sexuality and reproductive health information sensitivity")],
      "hiv-sti": [actCode("STD", "sexually transmitted disease information sensitivity")],
      "substance-use": [actCode("SUD", "substance use disorder information sensitivity")],
      genetic: [actCode("GDIS", "genetic disease information sensitivity")],
      "violence-abuse": [actCode("SDV", "sexual assault, abuse, or domestic violence information sensitivity")],
      "patient-restricted": [actCode("PRS", "patient requested information sensitivity")],
    });
  });

  it("marks an unlabelled record normal and any labelled record restricted", () => {
    expect(securityCodings([])).toEqual([confidentiality("N", "normal")]);
    for (const label of SENSITIVITY_LABELS) {
      expect(securityCodings([label])).toEqual([confidentiality("R", "restricted"), ...LABEL_SECURITY_CODINGS[label]]);
    }
  });

  it("gives the same codings whatever the order or repetition of the labels", () => {
    const codes = (labels: Parameters<typeof securityCodings>[0]) => securityCodings(labels).map((c) => c.code);
    expect(codes(["patient-restricted", "genetic", "mental-health", "genetic"])).toEqual(["R", "MH", "GDIS", "PRS"]);
    expect(codes(new Set(["mental-health", "patient-restricted", "genetic"] as const))).toEqual([
      "R",
      "MH",
      "GDIS",
      "PRS",
    ]);
  });
});
