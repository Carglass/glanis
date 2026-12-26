// @vitest-environment happy-dom
import type { Chart } from "@glanis/api-contract";
import type { Subject } from "@glanis/domain";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SummarySection } from "./SummarySection";

const summary = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

vi.mock("../api/runtime", () => ({ classify: (e: unknown) => ({ message: String(e) }) }));
vi.mock("../session/session", () => ({}));
vi.mock("../clinical/settings", () => ({ useUnits: () => "metric" }));
vi.mock("../encounters/client", () => ({
  useClinicalSummary: () => summary.current,
  usePatientEncounters: () => ({ isPending: false, error: null, data: [] }),
}));
vi.mock("../i18n/context", () => ({
  useI18n: () => ({ t: (key: string) => key, dateTime: String, category: String }),
}));
vi.mock("@tanstack/react-router", () => ({
  getRouteApi: () => ({ useNavigate: () => () => {} }),
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

it("never states empty clinical facts when the summary failed to load", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const chart = { patient: { linked: false }, received: [] } as unknown as Chart;
  const show = async (state: Record<string, unknown>) => {
    summary.current = state;
    await act(async () => root.render(<SummarySection subject={"subject-1" as Subject} chart={{ ...chart }} />));
    return container.textContent ?? "";
  };
  const facts = ["summary.allergiesUnknown", "summary.none", "summary.noVitals", "summary.noResults"];
  const empty = { allergies: [], problems: [], medications: [], recentResults: [], noKnownAllergies: false };
  try {
    const failed = await show({ isPending: false, isLoadingError: true, error: new Error("Unavailable") });
    expect(failed).toContain("Unavailable");
    expect(failed.match(/summary\.failed/g)).toHaveLength(5);
    for (const fact of facts) expect(failed).not.toContain(fact);

    const loaded = await show({ isPending: false, isLoadingError: false, error: null, data: empty });
    expect(loaded).not.toContain("summary.failed");
    for (const fact of facts) expect(loaded).toContain(fact);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
