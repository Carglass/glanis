// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { type CodePick, CodePicker } from "./CodePicker";

// The terminology search answers or fails only when the test says so.
let answer: (concepts: never[]) => void = () => {};
let fail: () => void = () => {};
vi.mock("../api/runtime", () => ({
  call: () =>
    new Promise((resolve, reject) => {
      answer = (concepts) => resolve({ concepts });
      fail = () => reject(new Error("search failed"));
    }),
}));

/** Renders a picker, types `zinc` and returns helpers to settle the search and press Enter. */
async function typeZinc(picks: CodePick[]) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CodePicker domain="lab" label="Find a lab test" allowUncoded onPick={(p) => picks.push(p)} />
      </QueryClientProvider>,
    ),
  );
  const input = container.querySelector("input") as HTMLInputElement;
  await act(async () => {
    input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    setValue?.call(input, "zinc");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return {
    container,
    enter: (isComposing = false) =>
      act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing, bubbles: true }))),
    settle: (how: () => void) =>
      act(async () => {
        how();
        // React Query notifies its observers on a timer.
        await new Promise((resolve) => setTimeout(resolve, 10));
      }),
    cleanup: async () => {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    },
  };
}

it("does not record Uncoded on Enter while the coded matches are still loading", async () => {
  const picks: CodePick[] = [];
  const t = await typeZinc(picks);
  try {
    expect(t.container.textContent).toContain("Searching…");
    await t.enter();
    expect(picks).toEqual([]);

    await t.settle(() => answer([]));
    expect(t.container.textContent).toContain("No coded match.");
    await t.enter(true);
    expect(picks).toEqual([]);
    await t.enter();
    expect(picks).toEqual([{ kind: "uncoded", text: "zinc" }]);
  } finally {
    await t.cleanup();
  }
});

it("keeps Uncoded on the keyboard when the search fails", async () => {
  const picks: CodePick[] = [];
  const t = await typeZinc(picks);
  try {
    await t.settle(() => fail());
    await t.enter();
    expect(picks).toEqual([{ kind: "uncoded", text: "zinc" }]);
  } finally {
    await t.cleanup();
  }
});

const concept = (display: string) => ({ system: "http://loinc.org", code: display, display }) as never;

/** Changes the text without `act`, so React schedules its renders as it does in a browser. */
function change(container: HTMLElement, text: string) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  const input = container.querySelector("input") as HTMLInputElement;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  return (key: string) => input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
}
const rendered = () => new Promise((resolve) => setTimeout(resolve, 20));

it.each([
  { earlier: "a coded match", concepts: [concept("Zinc")], keys: ["Enter"] },
  { earlier: "a coded match, after an arrow key", concepts: [concept("Zinc")], keys: ["ArrowDown", "Enter"] },
  { earlier: "the uncoded entry", concepts: [], keys: ["Enter"] },
])("does not record $earlier from earlier text on Enter right after the text changes", async ({ concepts, keys }) => {
  const picks: CodePick[] = [];
  const t = await typeZinc(picks);
  try {
    await t.settle(() => answer(concepts));
    const press = change(t.container, "iron");
    for (const key of keys) press(key);
    await rendered();
    expect(picks).toEqual([]);
    expect(t.container.textContent).toContain("Searching…");
  } finally {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await t.cleanup();
  }
});

it("does not record a match from earlier text on a click right after the text changes", async () => {
  const picks: CodePick[] = [];
  const t = await typeZinc(picks);
  try {
    await t.settle(() => answer([concept("Zinc")]));
    const zinc = t.container.querySelector('[role="option"]');
    expect(zinc?.textContent).toContain("Zinc");
    change(t.container, "iron");
    zinc?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await rendered();
    expect(picks).toEqual([]);
  } finally {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await t.cleanup();
  }
});

it("records the match for the current text when its results come from the cache", async () => {
  const picks: CodePick[] = [];
  const t = await typeZinc(picks);
  try {
    await t.settle(() => answer([concept("Zinc")]));
    change(t.container, "iron");
    await rendered();
    answer([concept("Iron")]);
    await rendered();
    expect(t.container.textContent).toContain("Iron");
    change(t.container, "zinc")("Enter");
    await rendered();
    expect(picks).toEqual([{ kind: "coded", concept: concept("Zinc") }]);
  } finally {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await t.cleanup();
  }
});
