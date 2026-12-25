// @vitest-environment happy-dom
import type { PatientAppointment, PatientSchedulingOverview } from "@glanis/api-contract";
import type { PatientScheduling } from "@glanis/patient-core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppointmentsScreen } from "./AppointmentsScreen";

const context = vi.hoisted(() => ({ wallet: {} as unknown }));
vi.mock("react-native", () => vi.importActual("react-native-web"));
vi.mock("../WalletContext", () => ({ useWallet: () => context }));
vi.mock("./RequestsScreen", () => ({ Approval: () => null }));

const NOW = new Date("2026-06-04T06:45:00.000Z");
const visit: PatientAppointment = {
  revision: 1,
  id: "visit",
  clinicianId: "c" as never,
  clinicianName: "Dr. C",
  appointmentTypeId: "t",
  appointmentTypeName: "Follow-up",
  start: "2026-06-04T07:00:00.000Z",
  end: "2026-06-04T07:15:00.000Z",
  status: "scheduled",
  reasonForVisit: null,
  checkedInAt: null,
  changeableUntil: "2026-06-04T07:00:00.000Z",
  checkInOpensAt: "2026-06-04T06:00:00.000Z",
  checkInClosesAt: "2026-06-04T07:30:00.000Z",
  checkInCodeRequired: false,
};
const overviewWith = (phone: string, revision: number): PatientSchedulingOverview => ({
  appointmentTypes: [{ id: "t", name: "Follow-up", durationMinutes: 15 }],
  providers: [],
  timeZone: "Europe/Paris",
  bookingHorizonDays: 28,
  contact: { phone, email: "", revision },
});

const api = {
  overview: vi.fn<PatientScheduling["overview"]>(),
  appointments: vi.fn<PatientScheduling["appointments"]>(),
  slots: vi.fn<PatientScheduling["slots"]>(),
  checkIn: vi.fn<PatientScheduling["checkIn"]>(),
  cancel: vi.fn<PatientScheduling["cancel"]>(),
};
let container: HTMLElement;
let root: Root;

const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement;
const press = (label: string) => act(async () => button(label).click());
const phone = () => container.querySelector<HTMLInputElement>('input[placeholder="Phone"]');
const minute = () => act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: NOW });
  vi.resetAllMocks();
  api.overview.mockResolvedValue(overviewWith("111", 1));
  api.appointments.mockResolvedValue([visit]);
  api.slots.mockResolvedValue({ slots: [], empty: "fully_booked", nextAvailable: null });
  api.checkIn.mockResolvedValue(visit);
  api.cancel.mockResolvedValue(visit);
  context.wallet = {
    connections: () => [{ status: "active", organizationId: "org", organizationName: "Northside" }],
    scheduling: () => api,
    pendingRequests: () => [],
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const render = () => act(async () => root.render(<AppointmentsScreen />));

it("polls appointments without requesting the overview", async () => {
  await render();
  expect([api.overview.mock.calls.length, api.appointments.mock.calls.length]).toEqual([1, 1]);

  api.appointments.mockResolvedValue([{ ...visit, clinicianName: "Dr. Moved" }]);
  await minute();
  expect(container.textContent).toContain("Dr. Moved");
  await minute();
  expect([api.overview.mock.calls.length, api.appointments.mock.calls.length]).toEqual([1, 3]);

  await press("Cancel visit");
  expect([api.overview.mock.calls.length, api.appointments.mock.calls.length]).toEqual([2, 4]);
});

it("keeps retrying the overview on the timer until it has loaded once", async () => {
  api.overview.mockRejectedValueOnce(new Error("offline"));
  await render();
  expect(container.textContent).toContain("Could not reach Northside");
  await minute();
  expect(container.textContent).toContain("Dr. C");
});

it("opens check-in with contact details edited elsewhere and submits their revision", async () => {
  await render();
  const late = Promise.withResolvers<PatientSchedulingOverview>();
  api.overview.mockReturnValueOnce(late.promise);
  await press("I'm here — check in");
  // No field to type in until the fresh details are here, so they can never replace typed text.
  expect(phone()).toBeNull();

  await act(async () => late.resolve(overviewWith("222", 2)));
  const input = phone() as HTMLInputElement;
  expect(input.value).toBe("222");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "333");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await minute();
  expect(phone()?.value).toBe("333");
  await press("Check in");
  expect(api.checkIn).toHaveBeenCalledWith(
    "visit",
    expect.objectContaining({ contact: { phone: "333", email: "", expectedRevision: 2 } }),
  );
});

it("shows a failed refresh when check-in opens, and offers retry and back", async () => {
  await render();
  api.overview.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("still offline"));
  await press("I'm here — check in");
  expect(container.textContent).toContain("Could not reach Northside");
  expect(container.textContent).toContain("offline");
  expect(phone()).toBeNull();
  await minute();
  expect(container.textContent).toContain("Could not reach Northside");

  await press("Try again");
  expect(container.textContent).toContain("still offline");
  await press("Back");
  expect(button("I'm here — check in")).toBeDefined();

  api.overview.mockResolvedValue(overviewWith("222", 2));
  await press("I'm here — check in");
  expect(phone()?.value).toBe("222");
});

it.each([
  ["Book a visit", "Visit type"],
  ["Reschedule", "Pick a new time"],
])("fetches the overview when %s opens", async (label, shown) => {
  await render();
  await press(label);
  expect(api.overview).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain(shown);
});

it("returns to the list when online booking was switched off", async () => {
  await render();
  api.overview.mockResolvedValue({ ...overviewWith("111", 1), appointmentTypes: [] });
  await press("Book a visit");
  expect(container.textContent).toContain("does not offer online booking yet");
});
