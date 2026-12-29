// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { createRetryableLazy, LazyChunk } from "./LazyBoundary";

it("catches a failed lazy chunk load without unmounting siblings and recovers on retry", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  let calls = 0;
  const chunk = createRetryableLazy(async () => {
    calls += 1;
    if (calls === 1) throw new Error("offline");
    return { default: ({ label }: { readonly label: string }) => <p>{label}</p> };
  });

  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <div>
          <span data-testid="shell">Shell stays mounted</span>
          <LazyChunk chunk={chunk} props={{ label: "Recovered view" }} loading={<p>Loading…</p>} />
        </div>,
      );
    });
    expect(container.querySelector('[data-testid="shell"]')?.textContent).toBe("Shell stays mounted");
    expect(container.textContent).toContain("Try again");
    expect(calls).toBe(1);

    await act(async () => {
      container.querySelector("button")?.click();
    });
    expect(container.textContent).toContain("Recovered view");
    expect(calls).toBe(2);
  } finally {
    await act(async () => root.unmount());
    errorSpy.mockRestore();
    vi.unstubAllGlobals();
  }
});
