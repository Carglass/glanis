// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ClinicalSettingsCard } from "./ClinicalSettingsCard";

vi.mock("../api/runtime", () => ({
  call: async () => ({
    terminologyRegion: "eu",
    unitSystem: "metric",
    resultRelease: "clinician-review",
    resultHoldDays: 5,
    updatedAt: "2026-12-01T00:00:00.000Z",
  }),
  classify: (e: unknown) => ({ message: String(e) }),
}));

it("restores a valid hold period when a blank one would be hidden by switching to immediate release", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ClinicalSettingsCard />
        </QueryClientProvider>,
      ),
    );
    // The settings query resolves, then the form copies it into its draft.
    for (let i = 0; i < 20 && !container.querySelector('input[type="number"]'); i++)
      await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    const days = container.querySelector('input[type="number"]') as HTMLInputElement;
    const save = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Save"),
    ) as HTMLButtonElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(days, "");
      days.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(save.disabled).toBe(true);

    const policy = [...container.querySelectorAll("select")].find((s) =>
      s.closest("label")?.textContent?.startsWith("Release results to the patient"),
    ) as HTMLSelectElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(policy, "immediate");
      policy.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector('input[type="number"]')).toBeNull();
    expect(save.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
