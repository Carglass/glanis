import { describe, expect, it } from "vite-plus/test";
import { validateChartSearch } from "./search";

describe("validateChartSearch", () => {
  it("keeps valid enumerations", () => {
    expect(validateChartSearch({ section: "sharing", cat: "medications", sort: "oldest" })).toEqual({
      section: "sharing",
      cat: "medications",
      sort: "oldest",
    });
  });

  it("drops unknown values and anything that is not an enumeration", () => {
    expect(validateChartSearch({ section: "admin", cat: "<script>", sort: 3, q: "Maya Lindqvist" })).toEqual({});
  });
});
