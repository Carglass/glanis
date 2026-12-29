import { describe, expect, it } from "vite-plus/test";
import { localeUnits } from "./localeUnits";

describe("localeUnits", () => {
  it("defaults to US customary only where it is customary", () => {
    expect(localeUnits("en-US")).toBe("us-customary");
    expect(localeUnits("es-US")).toBe("us-customary");
    expect(localeUnits("en-GB")).toBe("metric");
    expect(localeUnits("fr-FR")).toBe("metric");
    expect(localeUnits("zh-Hans-CN")).toBe("metric");
    expect(localeUnits("en")).toBe("metric");
  });
});
