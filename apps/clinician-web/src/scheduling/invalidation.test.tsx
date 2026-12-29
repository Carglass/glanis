// @vitest-environment happy-dom
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { DeskCalendar } from "./DeskCalendar";
import { SchedulingAdmin } from "./SchedulingAdmin";

const node = vi.hoisted(() => {
  const calls: string[] = [];
  const clinic = { timeZone: "UTC", hasTypes: true };
  const settings = () => ({
    timeZone: clinic.timeZone,
    selfCheckInRequiresCode: false,
    selfCheckInOpensMinutesBefore: 60,
    selfCheckInClosesMinutesAfter: 15,
    patientCancelCutoffHours: 24,
    patientBookingHorizonDays: 60,
  });
  const start = new Date().toISOString();
  const slot = { clinicianId: "clin-1", clinicianName: "Dr. One", start, end: start };
  let booked: object[] = [];
  const answers: Record<string, () => unknown> = {
    settings,
    updateSettings: settings,
    providers: () => ({ providers: [{ id: "clin-1", displayName: "Dr. One" }] }),
    listAppointmentTypes: () => ({
      appointmentTypes: clinic.hasTypes
        ? [
            {
              id: "type-1",
              name: "Visit",
              durationMinutes: 20,
              patientBookable: true,
              active: true,
              noteTemplateId: null,
            },
          ]
        : [],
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
    checkInCode: () => {
      const date = new Intl.DateTimeFormat("en-CA", { timeZone: clinic.timeZone }).format(new Date());
      return { date, code: `code-${date}`, required: false };
    },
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
        birthDate: "1990-07-05",
        mrn: "1",
        appointmentTypeId: "type-1",
        appointmentTypeName: "Visit",
        status: "scheduled",
        walkIn: false,
        bookedBy: "staff",
        reasonForVisit: null,
        encounterId: null,
        visit: null,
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
    clinic,
    role: "receptionist",
    api: { scheduling: group, encounters: group },
    reset: () => {
      calls.length = 0;
      booked = [];
      clinic.timeZone = "UTC";
      clinic.hasTypes = true;
    },
  };
});

vi.mock("../api/runtime", () => ({
  call: (request: (api: unknown) => unknown) => request(node.api),
  read: (request: (api: unknown) => unknown) => request(node.api),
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
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  useBlocker: () => undefined,
  useNavigate: () => async () => undefined,
}));

const CONFIGURATION = ["settings", "providers", "listAppointmentTypes", "listScheduleTemplates"];

let container: HTMLElement;
let unmount: () => Promise<void>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  node.reset();
});
afterEach(async () => {
  await unmount();
  focusManager.setFocused(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// The default staleTime is longer than a slow run, so nothing refetches on mount: only an invalidation does.
async function render(ui: ReactNode, staleTime = 60_000) {
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime } } });
  unmount = async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
  };
  const show = (next: ReactNode) =>
    act(async () => root.render(<QueryClientProvider client={client}>{next}</QueryClientProvider>));
  await show(ui);
  return show;
}

/** The app's default staleTime (session.tsx). */
const APP_AGE = 5_000;
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

/** Leaves the window hidden for `ms`, returns to it, and lists what that reloaded. */
async function away(ms: number) {
  await act(async () => focusManager.setFocused(false));
  await pass(ms);
  node.calls.length = 0;
  await act(async () => focusManager.setFocused(true));
  await pass(100);
  return [...node.calls].sort();
}

/** Waits for `find` to return an element, then for the queries it started to settle. */
async function until<T>(find: () => T | null | undefined): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const found = find();
    if (found) return found;
    if (vi.isFakeTimers()) await pass(10);
    else await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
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

it("reloads appointments but no setup when the desk returns within a minute", async () => {
  vi.useFakeTimers();
  node.role = "receptionist";
  await render(<DeskCalendar />, APP_AGE);
  await pass(100);
  // The booking panel reads the setup too: its components must not bring the short age back.
  await click(await button("Book"));
  await choose("type-1");
  await pass(100);

  expect(await away(10_000)).toEqual(["listAppointments", "slots"]);
  expect(await away(60_000)).toEqual([...CONFIGURATION, "listAppointments", "slots"].sort());
});

it("reloads the missing part of the setup as soon as the desk returns", async () => {
  vi.useFakeTimers();
  node.role = "receptionist";
  node.clinic.hasTypes = false;
  await render(<DeskCalendar />, APP_AGE);
  await pass(100);
  expect(container.textContent).toContain("Booking is not set up: no appointment types.");

  node.clinic.hasTypes = true;
  expect(await away(10_000)).toEqual(["listAppointmentTypes", "listAppointments"]);
  expect(container.textContent).not.toContain("Booking is not set up");
});

it("reloads the setup when scheduling setup opens soon after the calendar", async () => {
  vi.useFakeTimers();
  node.role = "receptionist";
  const show = await render(<DeskCalendar />, APP_AGE);
  await pass(10_000);
  node.calls.length = 0;

  node.role = "admin";
  await show(<SchedulingAdmin />);
  await pass(100);

  expect(node.calls).toEqual(expect.arrayContaining(CONFIGURATION));
});

it("reloads the check-in code on the calendar after an administrator saves the setup", async () => {
  vi.useFakeTimers();
  node.role = "receptionist";
  const show = await render(<DeskCalendar />, APP_AGE);
  await pass(100);
  node.role = "admin";
  await show(<SchedulingAdmin />);
  await pass(100);
  node.calls.length = 0;
  await click(await button("Save settings"));
  await pass(100);
  expect(node.calls).toEqual(expect.arrayContaining(CONFIGURATION));

  node.role = "receptionist";
  await show(<DeskCalendar />);
  await pass(100);
  expect(node.calls).toContain("checkInCode");
});

it("switches the check-in code at clinic midnight", async () => {
  // 23:58 in New York, already the next day in UTC: before the settings arrive the calendar asks
  // for the UTC day and gets the clinic's. That answer must not hide the new code after midnight.
  vi.useFakeTimers({ now: Date.parse("2026-07-02T03:58:00Z") });
  node.role = "receptionist";
  node.clinic.timeZone = "America/New_York";
  await render(<DeskCalendar />, APP_AGE);
  await pass(1_000);
  const shown = () => container.querySelector(".sched-code strong")?.textContent;
  expect(shown()).toBe("code-2026-07-01");

  await pass(118_000);
  expect(shown()).toBe("code-2026-07-01");
  await pass(2_000);
  await pass(100);
  expect(shown()).toBe("code-2026-07-02");
});
