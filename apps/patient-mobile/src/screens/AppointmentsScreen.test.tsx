// @vitest-environment happy-dom
import type { PatientSchedulingOverview, SlotsResult } from "@glanis/api-contract";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { AppointmentsScreen } from "./AppointmentsScreen";

const core = vi.hoisted(() => ({ groupings: 0 }));
// @ts-expect-error react-native-web ships no types.
vi.mock("react-native", () => import("react-native-web"));
vi.mock("@glanis/patient-core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@glanis/patient-core")>();
  return {
    ...real,
    slotsByDay: (...args: Parameters<typeof real.slotsByDay>) => {
      core.groupings++;
      return real.slotsByDay(...args);
    },
  };
});
vi.mock("./RequestsScreen", () => ({ Approval: () => null }));

const slot = (start: string) => ({ clinicianId: "c" as never, clinicianName: "Dr. C", start, end: start });
const overview: PatientSchedulingOverview = {
  appointmentTypes: [{ id: "t", name: "Follow-up", durationMinutes: 20 }],
  providers: [{ id: "c" as never, displayName: "Dr. C" }],
  timeZone: "Europe/Paris",
  bookingHorizonDays: 28,
  contact: { phone: "", email: "", revision: 0 },
};
const morning: SlotsResult = { slots: [slot("2026-06-02T07:00:00.000Z")], empty: null, nextAvailable: null };
const evening: SlotsResult = { slots: [slot("2026-06-02T22:30:00.000Z")], empty: null, nextAvailable: null };
const wallet = vi.hoisted(() => ({
  connections: () => [{ status: "active", organizationId: "org", organizationName: "Clinic" }],
  scheduling: vi.fn(),
}));
vi.mock("../WalletContext", () => ({ useWallet: () => ({ wallet }) }));

it("groups the open times once per loaded result, not on every character of the reason", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  wallet.scheduling.mockReturnValue({
    overview: async () => overview,
    appointments: async () => [],
    slots: async (query: { clinicianId?: string }) => (query.clinicianId ? evening : morning),
  });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const press = (role: string, label: string) =>
    act(async () =>
      [...container.querySelectorAll<HTMLElement>(`[role="${role}"]`)].find((e) => e.textContent === label)?.click(),
    );
  try {
    await act(async () => root.render(<AppointmentsScreen />));
    await press("button", "Book a visit");
    expect(container.textContent).toContain("09:00 · Dr. C");
    expect(core.groupings).toBe(1);

    const input = container.querySelector("input");
    if (!input) throw new Error("No reason field");
    for (const text of ["c", "co", "cou"]) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      // React resets a controlled field whose state did not change, so this proves the form rendered.
      expect(input.value).toBe(text);
    }
    expect(core.groupings).toBe(1);

    await press("checkbox", "Dr. C");
    expect(container.textContent).toContain("Wed 3 Jun");
    expect(container.textContent).toContain("00:30");
    expect(core.groupings).toBe(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
