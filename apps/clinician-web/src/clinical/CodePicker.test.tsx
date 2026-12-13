// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { type CodePick, CodePicker } from "./CodePicker";

// The terminology search answers only when the test says so.
let answer: (concepts: never[]) => void = () => {};
vi.mock("../api/runtime", () => ({
  call: () => new Promise((resolve) => (answer = (concepts) => resolve({ concepts }))),
}));

it("does not record Uncoded on Enter while the coded matches are still loading", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const picks: CodePick[] = [];
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <CodePicker domain="lab" label="Find a lab test" allowUncoded onPick={(p) => picks.push(p)} />
        </QueryClientProvider>,
      ),
    );
    const input = container.querySelector("input") as HTMLInputElement;
    const enter = () =>
      act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await act(async () => {
      input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      setValue?.call(input, "zinc");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("Searching…");

    await enter();
    expect(picks).toEqual([]);

    await act(async () => {
      answer([]);
      // React Query notifies its observers on a timer.
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(container.textContent).toContain("No coded match.");
    await enter();
    expect(picks).toEqual([{ kind: "uncoded", text: "zinc" }]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
