import { describe, expect, it } from "vitest";
import { validateChartSearch } from "./search";

describe("validateChartSearch", () => {
  it("keeps valid enumerations", () => {
    expect(validateChartSearch({ section: "shared", cat: "medications", sort: "oldest" })).toEqual({
      section: "shared",
      cat: "medications",
      sort: "oldest",
    });
  });

  it("accepts the summary section, the chart's default", () => {
    expect(validateChartSearch({ section: "summary" })).toEqual({ section: "summary" });
  });

  it("drops unknown values and anything that is not an enumeration", () => {
    expect(validateChartSearch({ section: "admin", cat: "<script>", sort: 3, q: "Maya Lindqvist" })).toEqual({});
  });
});
