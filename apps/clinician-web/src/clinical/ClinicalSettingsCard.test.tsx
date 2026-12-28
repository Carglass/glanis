// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { enter, mount } from "../test-dom";
import { ClinicalSettingsCard } from "./ClinicalSettingsCard";

const stored = {
  terminologyRegion: "eu",
  unitSystem: "metric",
  resultRelease: "clinician-review",
  resultHoldDays: 5,
  updatedAt: "2026-12-01T00:00:00.000Z",
};
const node = vi.hoisted(() => ({ answer: async (): Promise<unknown> => undefined }));
vi.mock("../api/runtime", () => ({
  call: () => node.answer(),
  classify: (e: unknown) => ({ message: String(e) }),
}));
vi.mock("@tanstack/react-router", () => ({ useBlocker: () => {} }));

async function open() {
  node.answer = async () => stored;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = await mount(
    <QueryClientProvider client={client}>
      <ClinicalSettingsCard />
    </QueryClientProvider>,
  );
  for (let i = 0; i < 20 && !container.querySelector('input[type="number"]'); i++)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  const days = container.querySelector('input[type="number"]') as HTMLInputElement;
  const save = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Save"),
  ) as HTMLButtonElement;
  return { container, days, save };
}

it("restores a valid hold period when a blank one would be hidden by switching to immediate release", async () => {
  const { container, days, save } = await open();
  await act(async () => enter(days, ""));
  expect(save.disabled).toBe(true);

  const policy = [...container.querySelectorAll("select")].find((s) =>
    s.closest("label")?.textContent?.startsWith("Release results to the patient"),
  ) as HTMLSelectElement;
  await act(async () => enter(policy, "immediate"));
  expect(container.querySelector('input[type="number"]')).toBeNull();
  expect(save.disabled).toBe(false);
});

it("keeps what is changed while a save is running", async () => {
  const { days, save } = await open();
  let finish = (_: unknown) => {};
  node.answer = () => new Promise((resolve) => (finish = resolve));
  await act(async () => enter(days, "7"));
  await act(async () => save.click());
  await act(async () => enter(days, "9"));
  await act(async () => finish({ ...stored, resultHoldDays: 7 }));
  for (let i = 0; i < 20 && save.disabled; i++)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  expect(days.value).toBe("9");
  expect(save.disabled).toBe(false);
});
