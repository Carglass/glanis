// @vitest-environment happy-dom
import type { Patient } from "@glanis/api-contract";
import type { Subject } from "@glanis/domain";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { CommandPalette } from "./CommandPalette";
import { Patients } from "./Patients";

const app = vi.hoisted(() => ({
  patients: [] as Patient[],
  role: "physician",
  openTabs: [] as Subject[],
  current: undefined as Subject | undefined,
  navigate: vi.fn(async () => undefined),
  lock: vi.fn(),
}));

vi.mock("./queries", () => ({ usePatients: () => ({ data: { patients: app.patients }, isSuccess: true }) }));
vi.mock("../routes", () => ({ preloadRoute: {} }));
vi.mock("../session/session", () => ({
  useSignedIn: () => ({
    session: { clinician: { role: app.role, displayName: "Dr. Day", organization: { name: "Clinic" } } },
    workspace: {
      subscribe: () => () => undefined,
      snapshot: () => 0,
      openTabs: () => app.openTabs,
      tabView: () => ({}),
    },
    lock: app.lock,
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  useBlocker: () => undefined,
  useNavigate: () => app.navigate,
  useParams: () => ({ subject: app.current }),
  Link: (props: { children: ReactNode; "aria-current"?: "page" }) => (
    <a href="#row" aria-current={props["aria-current"]}>
      {props.children}
    </a>
  ),
}));

const patient = (i: number, over: Partial<Patient> = {}): Patient => ({
  subject: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` as Subject,
  displayName: `Patient ${String(i).padStart(3, "0")}`,
  birthDate: "1990-07-05",
  mrn: `M-${i}`,
  phone: "",
  email: "",
  revision: 1,
  linked: false,
  linkGeneration: null,
  deviceRevokedAt: null,
  ...over,
});
const many = (n: number) => Array.from({ length: n }, (_, i) => patient(i + 1));
/** Listed last, so past the cut whenever 50 others are registered. */
const noor = patient(999, {
  displayName: "Noor Haddad",
  birthDate: "1979-03-22",
  mrn: "NS-1001",
  phone: "+1 555 9870 222",
  email: "nh@example.org",
});

let container: HTMLElement;
let show: (ui: ReactNode) => Promise<void>;
let unmount: () => Promise<void>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  app.role = "physician";
  app.patients = [];
  app.openTabs = [];
  app.current = undefined;
  app.navigate.mockClear();
  app.lock.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  show = (ui) => act(async () => root.render(ui));
  unmount = async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(async () => root.unmount());
    container.remove();
  };
});
afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
});

const input = () => {
  const found = document.querySelector<HTMLInputElement>("input");
  if (!found) throw new Error("No search input");
  return found;
};
const setText = (text: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input(), text);
  input().dispatchEvent(new Event("input", { bubbles: true }));
};
const type = (text: string) => act(async () => setText(text));
const texts = (selector: string) => [...document.querySelectorAll(selector)].map((e) => e.textContent ?? "");
/** What a screen reader reads after the search field's name. */
const description = () => document.getElementById(input().getAttribute("aria-describedby") ?? "")?.textContent;

describe("patients page", () => {
  const rows = () => texts(".patient-list a");

  it("lists 50 of 51 patients, says so, and finds the last by search", async () => {
    app.patients = [...many(50), noor];
    await show(<Patients />);
    expect(rows()).toHaveLength(50);
    expect(description()).toBe("Showing 50 of 51. Search to narrow.");

    await type("haddad 1979");
    expect(rows()).toEqual([expect.stringContaining("Noor Haddad")]);
    expect(description()).toBeUndefined();
  });

  it("shows no hint for 50 patients", async () => {
    app.patients = many(50);
    await show(<Patients />);
    expect(rows()).toHaveLength(50);
    expect(container.textContent).not.toContain("Search to narrow");
  });

  it("offers registration to the front desk, and sends a physician to the schedule for it", async () => {
    app.patients = [noor];
    const register = () => texts("button").filter((b) => b === "+ Register");
    await show(<Patients />);
    expect(register()).toEqual([]);
    await type("nobody");
    expect(container.textContent).toContain("choose Book or Walk-in in the schedule");

    app.role = "receptionist";
    await show(<Patients key="desk" />);
    expect(register()).toHaveLength(1);
  });
});

describe("palette", () => {
  const palette = <CommandPalette onOpenChange={() => undefined} onSignOut={() => undefined} />;
  const options = () => texts("[cmdk-item]");
  const selected = () => texts('[cmdk-item][aria-selected="true"]');
  const enter = () => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  const opened = (p: Patient) => expect.objectContaining({ params: { subject: p.subject } });

  it("lists 50 of 51 patients and says so outside the listbox", async () => {
    app.patients = [...many(50), noor];
    await show(palette);
    expect(options().filter((o) => o.startsWith("Patient "))).toHaveLength(50);
    expect(options().join()).not.toContain("Noor");
    expect(description()).toBe("Showing 50 of 51. Search to narrow.");
    expect(document.querySelector('[role="listbox"]')?.textContent).not.toContain("Search to narrow");
    expect(document.querySelector('[role="status"], [aria-live]')).toBeNull();
  });

  it("shows no hint for 50 patients", async () => {
    app.patients = many(50);
    await show(palette);
    expect(document.body.textContent).not.toContain("Search to narrow");
  });

  it.each(["Noor Haddad", "haddad noor", "1979-03-22", "NS-1001", "nh@example", "555 9870", "555.987"])(
    "finds and selects the 51st patient by %s",
    async (query) => {
      app.patients = [...many(50), noor];
      await show(palette);
      await type(query);
      expect(selected()).toEqual(["Noor Haddad · 1979-03-22 · MRN NS-1001"]);
    },
  );

  it("selects nobody when no patient matches, even one whose chart is open", async () => {
    app.patients = [...many(50), noor];
    app.openTabs = [noor.subject];
    await show(palette);
    // Letters of the name, and digits of the subject, that cmdk's own fuzzy filter accepts.
    for (const query of ["nrhdd", "0000 999"]) {
      await type(query);
      expect(options()).toEqual([]);
      enter();
    }
    expect(app.navigate).not.toHaveBeenCalled();
  });

  it("still finds an open chart by its patient", async () => {
    app.patients = [...many(50), noor];
    app.openTabs = [noor.subject];
    await show(palette);
    await type("haddad noor");
    expect(options()).toEqual(Array(2).fill("Noor Haddad · 1979-03-22 · MRN NS-1001"));
  });

  it("selects the Lock workspace command for lock, not a patient", async () => {
    // cmdk's own fuzzy filter would list Lo Chick, and the Patients group comes first.
    app.patients = [patient(801, { displayName: "Lo Chick" }), ...many(50)];
    await show(palette);
    await type("lock");
    expect(selected()).toEqual(["Lock workspace"]);
    enter();
    expect(app.lock).toHaveBeenCalledWith("manual");
    expect(app.navigate).not.toHaveBeenCalled();
  });

  it("acts on the current text when Enter comes straight after typing or backspacing", async () => {
    const ann = patient(1, { displayName: "Ann" });
    const anna = patient(2, { displayName: "Anna" });
    app.patients = [ann, anna, ...many(50).slice(2), noor];
    await show(palette);
    // No act() from here: it would also flush work the app had deferred past the key press.
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    const typeThenEnter = async (text: string) => {
      setText(text);
      await Promise.resolve();
      enter();
    };
    await typeThenEnter("noor");
    expect(app.navigate).toHaveBeenLastCalledWith(opened(noor));
    await typeThenEnter("anna");
    expect(app.navigate).toHaveBeenLastCalledWith(opened(anna));
    await typeThenEnter("ann");
    expect(app.navigate).toHaveBeenLastCalledWith(opened(ann));
    await typeThenEnter("annx");
    expect(app.navigate).toHaveBeenCalledTimes(3);
    await typeThenEnter("ann");
    expect(app.navigate).toHaveBeenCalledTimes(4);
    expect(app.navigate).toHaveBeenLastCalledWith(opened(ann));
    await typeThenEnter("zzz");
    expect(app.navigate).toHaveBeenCalledTimes(4);
  });
});
