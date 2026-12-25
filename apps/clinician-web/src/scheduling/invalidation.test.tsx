// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DeskCalendar } from "./DeskCalendar";
import { SchedulingAdmin } from "./SchedulingAdmin";

const node = vi.hoisted(() => {
  const calls: string[] = [];
  const settings = {
    timeZone: "UTC",
    selfCheckInRequiresCode: false,
    selfCheckInOpensMinutesBefore: 60,
    selfCheckInClosesMinutesAfter: 15,
    patientCancelCutoffHours: 24,
    patientBookingHorizonDays: 60,
  };
  const start = new Date().toISOString();
  const slot = { clinicianId: "clin-1", clinicianName: "Dr. One", start, end: start };
  let booked: object[] = [];
  const answers: Record<string, () => unknown> = {
    settings: () => settings,
    updateSettings: () => settings,
    providers: () => ({ providers: [{ id: "clin-1", displayName: "Dr. One" }] }),
    listAppointmentTypes: () => ({
      appointmentTypes: [
        { id: "type-1", name: "Visit", durationMinutes: 20, patientBookable: true, active: true, noteTemplateId: null },
      ],
    }),
    listScheduleTemplates: () => ({
      templates: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
        id: `block-${weekday}`,
        clinicianId: "clin-1",
        weekday,
        startTime: "00:00",
        endTime: "00:00",
        slotMinutes: 20,
        effectiveFrom: "2020-01-01",
        effectiveTo: null,
      })),
    }),
    checkInCode: () => ({ date: start.slice(0, 10), code: "123456", required: false }),
    listAppointments: () => ({ appointments: booked }),
    slots: () => ({ slots: [slot], empty: null, nextAvailable: null }),
    history: () => ({ events: [] }),
    listTemplates: () => ({ templates: [] }),
    book: () => {
      const appointment = {
        ...slot,
        id: "appt-1",
        subject: "subject-1",
        patientName: "Maya Day",
        appointmentTypeId: "type-1",
        appointmentTypeName: "Visit",
        status: "scheduled",
        walkIn: false,
        bookedBy: "staff",
        reasonForVisit: null,
        encounterId: null,
        checkedInAt: null,
        checkInSource: null,
        cancelReason: null,
        revision: 1,
      };
      booked = [appointment];
      return appointment;
    },
  };
  const group = new Proxy(
    {},
    {
      get: (_, name: string) => async () => {
        calls.push(name);
        const answer = answers[name];
        if (!answer) throw new Error(`Unexpected call ${name}`);
        return answer();
      },
    },
  );
  return {
    calls,
    role: "receptionist",
    api: { scheduling: group, encounters: group },
    reset: () => {
      calls.length = 0;
      booked = [];
    },
  };
});

vi.mock("../api/runtime", () => ({
  call: (request: (api: unknown) => unknown) => request(node.api),
  classify: (e: unknown) => ({ message: String(e) }),
}));
vi.mock("../session/session", () => ({
  useSignedIn: () => ({
    session: { clinician: { role: node.role, organization: { name: "Clinic" } } },
    workspace: { tabView: () => ({}) },
  }),
}));
vi.mock("../workspace/queries", () => ({
  CURRENT_PATIENTS_STALE_MS: 5_000,
  patientsKey: ["patients"],
  usePatients: () => ({
    data: { patients: [{ subject: "subject-1", displayName: "Maya Day", birthDate: "1990-07-05", mrn: "1" }] },
    isSuccess: true,
    error: null,
  }),
}));
vi.mock("../workspace/Registration", () => ({ Registration: () => null }));
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: ReactNode }) => <span>{children}</span> }));

const CONFIGURATION = ["settings", "providers", "listAppointmentTypes", "listScheduleTemplates"];

let container: HTMLElement;
let unmount: () => Promise<void>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  node.reset();
});
afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
});

async function render(ui: ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  // Longer than the app's staleTime, so a slow run never refetches on mount: only an invalidation does.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  unmount = async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
  };
  await act(async () => root.render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>));
}

/** Waits for `find` to return an element, then for the queries it started to settle. */
async function until<T>(find: () => T | null | undefined): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const found = find();
    if (found) return found;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
  throw new Error(`Not found in: ${container.textContent}`);
}
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 50)));

const button = (label: string, within = "") =>
  until(() =>
    [...container.querySelectorAll<HTMLButtonElement>(`${within} button`)].find(
      (b) => b.textContent?.trim() === label && !b.disabled,
    ),
  );
const click = (element: HTMLElement) => act(async () => element.click());
async function choose(value: string) {
  const select = await until(() =>
    [...container.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === value)),
  );
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("refreshes the calendar but no clinic configuration after a booking", async () => {
  node.role = "receptionist";
  await render(<DeskCalendar />);
  await until(() => container.querySelector(".sched-block"));
  await click(await button("Book"));
  await choose("subject-1");
  await choose("type-1");
  await click(await until(() => container.querySelector<HTMLButtonElement>('[role="option"]')));
  await settle();
  node.calls.length = 0;

  await click(await button("Book", "aside"));
  await until(() => container.querySelector(".sched-appt"));
  await settle();

  expect(node.calls).toContain("book");
  expect(node.calls).toContain("listAppointments");
  expect(node.calls.filter((name) => CONFIGURATION.includes(name))).toEqual([]);
  expect(node.calls).not.toContain("checkInCode");
});

it("refreshes the clinic configuration after an administrator saves it", async () => {
  node.role = "admin";
  await render(<SchedulingAdmin />);
  const save = await button("Save settings");
  await settle();
  node.calls.length = 0;

  await click(save);
  await settle();

  expect(node.calls[0]).toBe("updateSettings");
  expect(node.calls).toEqual(expect.arrayContaining(CONFIGURATION));
});
