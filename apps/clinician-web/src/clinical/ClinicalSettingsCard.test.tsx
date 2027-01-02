// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { expect, it, vi } from "vite-plus/test";
import { enter, mount } from "../test-dom";
import { ClinicalSettingsCard } from "./ClinicalSettingsCard";

vi.mock("../api/runtime", () => ({
  call: async () => ({
    terminologyRegion: "eu",
    unitSystem: "metric",
    imagingRelease: "clinician-review",
    imagingHoldDays: 5,
    criticalReviewMinutes: 60,
    updatedAt: "2026-12-01T00:00:00.000Z",
  }),
  classify: (e: unknown) => ({ message: String(e) }),
}));
vi.mock("@tanstack/react-router", () => ({ useBlocker: () => {} }));

it("restores a valid hold period when a blank one would be hidden by switching to immediate release", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = await mount(
    <QueryClientProvider client={client}>
      <ClinicalSettingsCard />
    </QueryClientProvider>,
  );
  // The settings query resolves, then the form copies it into its draft.
  for (let i = 0; i < 20 && !container.querySelector('input[type="number"]'); i++)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  const days = container.querySelector('input[type="number"]') as HTMLInputElement;
  const save = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Save"),
  ) as HTMLButtonElement;
  await act(async () => enter(days, ""));
  expect(save.disabled).toBe(true);

  const policy = [...container.querySelectorAll("select")].find((s) =>
    s.closest("label")?.textContent?.startsWith("Release imaging reports to the patient"),
  ) as HTMLSelectElement;
  await act(async () => enter(policy, "immediate"));
  expect(container.textContent).not.toContain("Release automatically after");
  expect(save.disabled).toBe(false);
});
