// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DecimalInput } from "./StructuredEditor";

function Harness({ stored }: { stored: (number | undefined)[] }) {
  const [value, setValue] = useState<number | undefined>();
  return (
    <DecimalInput
      value={value}
      onChange={(n) => {
        stored.push(n);
        setValue(n);
      }}
    />
  );
}

it("keeps a typed separator, ignores non-numeric keystrokes and clears an unfinished entry on blur", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const stored: (number | undefined)[] = [];
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  try {
    await act(async () => root.render(<Harness stored={stored} />));
    const input = container.querySelector("input") as HTMLInputElement;
    const type = (text: string) =>
      act(async () => {
        setValue?.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const blur = () => act(async () => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));

    await type("3.");
    expect(input.value).toBe("3.");
    await type("3.9");
    expect(stored.at(-1)).toBe(3.9);
    await type("3..9");
    expect(input.value).toBe("3.9");

    await type("-");
    expect(stored.at(-1)).toBeUndefined();
    await blur();
    expect(input.value).toBe("");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
