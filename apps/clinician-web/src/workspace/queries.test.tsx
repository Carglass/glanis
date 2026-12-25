// @vitest-environment happy-dom
import type { Patient } from "@glanis/api-contract";
import type { Subject } from "@glanis/domain";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RegistrationRoute } from "../chart/ChartRoute";
import { PatientPicker } from "../scheduling/DeskCalendar";
import { patientsKey, useChart, usePatient, usePatients, useRefreshChart } from "./queries";

const node = vi.hoisted(() => ({
  patients: [] as Patient[],
  listReads: 0,
  listFails: false,
  api: {} as Record<string, unknown>,
}));

vi.mock("../api/runtime", () => ({
  call: (request: (api: unknown) => unknown) => request(node.api),
  classify: (e: unknown) => ({ message: String(e) }),
}));
vi.mock("../session/session", () => ({
  useSignedIn: () => ({ session: { clinician: { role: "receptionist", organization: { name: "Clinic" } } } }),
}));
vi.mock("../i18n/context", () => ({ useI18n: () => ({ t: (key: string) => key, dateTime: String }) }));
vi.mock("@tanstack/react-router", () => ({
  getRouteApi: () => ({}),
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

const maya = "subject-1" as Subject;
const noor = "subject-2" as Subject;
const patient = (subject: Subject, displayName: string, linked = false): Patient => ({
  subject,
  displayName,
  birthDate: "1990-07-05",
  mrn: subject,
  phone: "",
  email: "",
  revision: 1,
  linked,
  linkGeneration: null,
  deviceRevokedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
});

let container: HTMLElement;
let client: QueryClient;
let show: (ui: ReactNode) => Promise<void>;
let unmount: () => Promise<void>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: 1_000_000 });
  node.patients = [patient(maya, "Maya Day")];
  node.listReads = 0;
  node.listFails = false;
  node.api = {
    clinician: {
      listPatients: async () => {
        node.listReads++;
        if (node.listFails) throw new Error("Unavailable");
        return { patients: node.patients };
      },
      chart: async ({ params }: { params: { subject: Subject } }) => ({
        patient: node.patients.find((p) => p.subject === params.subject),
      }),
      registerPatient: async ({ payload }: { payload: { displayName: string } }) => {
        const created = patient(noor, payload.displayName);
        node.patients = [...node.patients, created];
        return created;
      },
    },
  };
  // The app's default (see session.tsx): the list must not depend on it.
  client = new QueryClient({ defaultOptions: { queries: { staleTime: 5_000, retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  show = async (ui) => {
    await act(async () => root.render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>));
    await wait(0);
  };
  unmount = async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
  };
});
afterEach(async () => {
  await unmount();
  focusManager.setFocused(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
const refocus = async () => {
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await wait(0);
};
const click = async (label: string) => {
  const button = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
  if (!button) throw new Error(`No button ${label} in: ${container.textContent}`);
  await act(async () => button.click());
  await wait(0);
};
const updatedAt = () => client.getQueryState(patientsKey)?.dataUpdatedAt;

function List() {
  const patients = usePatients().data?.patients ?? [];
  return <ul>{patients.map((p) => `${p.displayName} ${p.linked ? "linked" : "not linked"};`)}</ul>;
}
function OpenChart({ subject }: { subject: Subject }) {
  useChart(subject);
  const refresh = useRefreshChart(subject);
  return (
    <button type="button" onClick={() => void refresh()}>
      Refresh
    </button>
  );
}
const Tab = ({ subject }: { subject: Subject }) => <b>{usePatient(subject)?.displayName ?? "Unnamed"}</b>;

it("keeps the list's age when a chart opens, and still updates the link status", async () => {
  await show([<List key="list" />]);
  const loaded = updatedAt();
  await wait(30_000);
  await show([<List key="list" />, <OpenChart key="same" subject={maya} />]);
  expect(updatedAt()).toBe(loaded);

  await show([<List key="list" />]);
  await wait(20_000);
  node.patients = [patient(maya, "Maya Day", true)];
  await show([<List key="list" />, <OpenChart key="linked" subject={maya} />]);
  expect(container.textContent).toContain("Maya Day linked");
  expect(updatedAt()).toBe(loaded);
  expect(node.listReads).toBe(1);

  await wait(10_000);
  await refocus();
  expect(node.listReads).toBe(2);
});

it("leaves a list whose refresh failed stale when a chart changes a link status", async () => {
  await show([<List key="list" />]);
  node.listFails = true;
  await act(async () => client.invalidateQueries({ queryKey: patientsKey }));
  node.listFails = false;
  node.patients = [patient(maya, "Maya Day", true)];
  await show([<List key="list" />, <OpenChart key="chart" subject={maya} />]);
  expect(container.textContent).toContain("Maya Day linked");
  const reads = node.listReads;
  await refocus();
  expect(node.listReads).toBe(reads + 1);
});

it("refetches the list for names on window focus only once it is a minute old", async () => {
  await show([<List key="list" />]);
  await wait(59_000);
  await refocus();
  expect(node.listReads).toBe(1);
  await wait(1_000);
  await refocus();
  expect(node.listReads).toBe(2);
});

it("refetches at once on Refresh", async () => {
  await show([<List key="list" />, <OpenChart key="chart" subject={maya} />]);
  node.patients = [...node.patients, patient(noor, "Noor Haddad")];
  await click("Refresh");
  expect(container.textContent).toContain("Noor Haddad");
});

it("names the tab of a patient another desk registered since the list loaded", async () => {
  await show([<List key="list" />, <Tab key={maya} subject={maya} />]);
  node.patients = [...node.patients, patient(noor, "Noor Haddad")];
  await wait(6_000);
  await show([<List key="list" />, <Tab key={maya} subject={maya} />, <Tab key={noor} subject={noor} />]);
  expect(container.querySelectorAll("b")[1]?.textContent).toBe("Noor Haddad");
  expect(node.listReads).toBe(2);
});

it.each([
  ["patient picker", <PatientPicker key="view" value="" onChange={() => undefined} />, "Noor Haddad"],
  ["registration view", <RegistrationRoute key="view" subject={noor} />, "Noor Haddad"],
])("shows the %s a list at most 5 s old", async (_, view, expected) => {
  await show([<List key="list" />]);
  node.patients = [...node.patients, patient(noor, "Noor Haddad")];
  await wait(4_000);
  await show([<List key="list" />, view]);
  expect(node.listReads).toBe(1);
  await show([<List key="list" />]);
  await wait(2_000);
  await show([<List key="list" />, view]);
  expect(node.listReads).toBe(2);
  expect(container.textContent).toContain(expected);

  await wait(6_000);
  await refocus();
  expect(node.listReads).toBe(3);
});

it("shows a patient registered here at once", async () => {
  const onChange = vi.fn();
  await show([<List key="list" />, <PatientPicker key="picker" value="" onChange={onChange} />]);
  await click("Register new patient");
  const name = container.querySelector<HTMLInputElement>("form input[required]");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(name, "Noor Haddad");
    name?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await wait(0);
  expect(onChange).toHaveBeenLastCalledWith(noor);
  expect(container.querySelector("ul")?.textContent).toContain("Noor Haddad");
  expect(node.listReads).toBe(2);
});
