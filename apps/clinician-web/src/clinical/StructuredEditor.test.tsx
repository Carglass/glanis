// @vitest-environment happy-dom
import type { LabObservation } from "@glanis/domain";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DecimalInput, ObservationRow, type Structured, StructuredEditor } from "./StructuredEditor";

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

    await type("0,125");
    expect(stored.at(-1)).toBe(0.125);

    // One thousand or one: stores neither, and stays visible and invalid until it is rewritten.
    await type("1,000");
    expect(stored.at(-1)).toBeUndefined();
    await blur();
    expect(input.value).toBe("1,000");
    expect(input.validationMessage).toBe("Type 1000 or 1.000");
    expect(container.textContent).toContain("Type 1000 or 1.000");
    await type("1000");
    expect(stored.at(-1)).toBe(1000);
    expect(input.checkValidity()).toBe(true);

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

function ObservationHarness({ start, stored }: { start: LabObservation; stored: LabObservation[] }) {
  const [value, setValue] = useState(start);
  return (
    <ObservationRow
      value={value}
      onChange={(next) => {
        stored.push(next);
        setValue(next);
      }}
      onRemove={() => {}}
    />
  );
}

it("keeps a result value's typed decimals and drops a coded value once one is typed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const stored: LabObservation[] = [];
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  const start: LabObservation = {
    name: "Haemoglobin",
    valueCode: { system: "http://snomed.info/sct", code: "260385009" },
  };
  try {
    await act(async () => root.render(<ObservationHarness start={start} stored={stored} />));
    const input = container.querySelector("input") as HTMLInputElement;
    const type = (text: string) =>
      act(async () => {
        setValue?.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });

    await type("5");
    expect(stored.at(-1)).toEqual({ name: "Haemoglobin", value: 5 });
    await type("5.0");
    expect(input.value).toBe("5.0");
    await type("5.05");
    expect(stored.at(-1)?.value).toBe(5.05);
    await type("5,");
    expect(input.value).toBe("5,");
    await type("trace");
    expect(stored.at(-1)).toEqual({ name: "Haemoglobin", valueText: "trace" });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

vi.mock("./CodePicker", () => ({ CodePicker: () => null }));

function MedicationHarness({ stored }: { stored: Structured[] }) {
  const [value, setValue] = useState<Structured>({
    clinicalStatus: "active",
    medication: { status: "active", source: "prescribed", dosage: { dose: { value: 25, unit: "ug" } } },
  });
  return (
    <StructuredEditor
      category="medications"
      title="Levothyroxine"
      value={value}
      onChange={(next) => {
        stored.push(next);
        setValue(next);
      }}
    />
  );
}

it("keeps the dose unit while the dose is retyped", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  const stored: Structured[] = [];
  try {
    await act(async () => root.render(<MedicationHarness stored={stored} />));
    const input = container.querySelector("input[inputmode=decimal]") as HTMLInputElement;
    const type = (text: string) =>
      act(async () => {
        setValue?.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await type("");
    expect(stored.at(-1)?.medication?.dosage).toBeUndefined();
    await type("50");
    expect(stored.at(-1)?.medication?.dosage?.dose).toEqual({ value: 50, unit: "ug" });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
