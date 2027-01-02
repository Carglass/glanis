// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { Results, ResultsCount } from "./Results";

const node = vi.hoisted(() => ({ api: {} as unknown, clinician: {} as unknown }));

vi.mock("../api/runtime", () => ({
  call: async (request: (api: unknown) => unknown) => request(node.api),
  classify: (e: unknown) => ({ message: String(e) }),
}));
vi.mock("../session/session", () => ({ useSignedIn: () => ({ session: { clinician: node.clinician } }) }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

const order = (patient: string, owner: string, change = {}) => ({
  id: patient,
  status: "placed",
  expectedBy: "2020-01-02",
  placedAt: "2020-01-01T00:00:00.000Z",
  owner: { clinicianId: owner, displayName: owner },
  patient: { subject: patient, displayName: patient, birthDate: "1990-07-05", mrn: "1" },
  ...change,
});

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  node.api = {
    reports: {
      unreviewed: () => ({ results: [] }),
      held: () => ({ reports: [] }),
      followUps: () => ({ followUps: [] }),
    },
    labOrders: {
      outstanding: () => ({
        orders: [
          order("Ada Brandt", "brandt"),
          order("Ben Silva", "silva"),
          order("Cy Departed", "departed"),
          order("Di Notdue", "brandt", { expectedBy: "2999-01-01" }),
          order("Ed Cancelled", "brandt", { status: "cancelled" }),
        ],
      }),
    },
    practice: { careTeam: () => ({ staff: [{ clinicianId: "brandt" }, { clinicianId: "silva" }] }) },
  };
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const open = async (id: string, role: string) => {
  node.clinician = { id, role };
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ResultsCount />
        <Results />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => act(async () => expect(missing()).not.toEqual([])));
};
const missing = () =>
  [...container.querySelectorAll("[aria-labelledby=missing-heading] li strong")].map((p) => p.textContent);

it("gives a result that is not back in time to its order's owner, or to everyone once the owner has left", async () => {
  await open("brandt", "physician");
  expect(missing()).toEqual(["Ada Brandt", "Cy Departed"]);
  expect(container.querySelector(".count")?.textContent).toBe("2");
  await act(async () => container.querySelector<HTMLInputElement>("input[type=checkbox]")?.click());
  expect(missing()).toEqual(["Ada Brandt", "Ben Silva", "Cy Departed"]);
});

it("shows a nurse every missing result, and counts the nurse's own", async () => {
  await open("silva", "nurse");
  expect(missing()).toEqual(["Ada Brandt", "Ben Silva", "Cy Departed"]);
  expect(container.querySelector(".count")?.textContent).toBe("2");
});
