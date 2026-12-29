import type { Patient } from "@glanis/api-contract";
import { describe, expect, it } from "vite-plus/test";
import { patientMatcher } from "./patientSearch";

const noor = {
  displayName: "Noor Haddad",
  birthDate: "1979-03-22",
  mrn: "NS-1001",
  phone: "+1 555 0100 222",
  email: "noor@example.org",
} as Patient;
const matches = (query: string) => patientMatcher(query)(noor);

describe("patientMatcher", () => {
  it.each([
    ["nothing", "  "],
    ["part of a name", "or had"],
    ["any case", "NOOR HADDAD"],
    ["birth date", "1979-03"],
    ["MRN", "ns-1001"],
    ["email", "noor@"],
    ["phone as stored", "+1 555 0100"],
    ["phone with other punctuation", "(555) 010-0222"],
  ])("still matches %s", (_, query) => {
    expect(matches(query)).toBe(true);
  });

  it.each([
    ["swapped word order", "haddad noor"],
    ["name and birth year", "Haddad  1979"],
    ["name and phone", "noor 555-0100"],
    ["dotted phone", "555.0100.222"],
  ])("matches %s", (_, query) => {
    expect(matches(query)).toBe(true);
  });

  it.each(["noor 1980", "haddad maya", "555.987", "zzz"])("does not match %s", (query) => {
    expect(matches(query)).toBe(false);
  });
});
