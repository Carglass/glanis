// @vitest-environment happy-dom
import type { ActiveRecord, Chart, ClinicalSummary, ResultReview, StaffRef } from "@glanis/api-contract";
import type { ExternalAuthor, RecordContent, Subject } from "@glanis/domain";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { DraftAutosaver } from "../drafts/autosaver";
import type { ChartSearch } from "../search";
import { PatientChart } from "./PatientChart";

const maya = "subject-1" as Subject;
const AT = "2026-01-01T00:00:00.000Z";

const node = vi.hoisted(() => ({
  /** Requests that write a "chart viewed" entry to the patient's activity log. */
  views: [] as string[],
  api: {} as unknown,
  session: {} as unknown,
  search: {} as unknown,
  navigated: () => {},
}));

vi.mock("../api/runtime", () => ({
  call: async (request: (api: unknown) => unknown) => request(node.api),
  read: async (request: (api: unknown) => unknown) => request(node.api),
  classify: (e: unknown) => ({ message: String(e) }),
}));
vi.mock("../session/session", () => ({ useSignedIn: () => node.session }));
vi.mock("@tanstack/react-router", () => ({
  getRouteApi: () => ({
    useSearch: () => node.search,
    useNavigate: () => (to: { search: (prev: unknown) => unknown }) => {
      node.search = to.search(node.search);
      node.navigated();
    },
  }),
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

interface Entry {
  readonly id: string;
  readonly category: "conditions" | "results";
  readonly title: string;
  readonly releaseAt?: string;
  readonly reportedBy?: ExternalAuthor;
  /** The version it replaces. */
  readonly replaces?: string;
  readonly interprets?: RecordContent["interprets"];
}

/** The clinic's record of one patient, answering as Core does: the chart and its summary come from the same rows. */
function clinic() {
  let entries: Entry[] = [
    { id: "asthma", category: "conditions", title: "Asthma" },
    { id: "lipids", category: "results", title: "Lipid panel", releaseAt: "2999-01-01T00:00:00.000Z" },
  ];
  let reviews: ResultReview[] = [];
  let drafts = [
    { id: "draft-1", revision: "r1", subject: maya, category: "conditions", labels: [], updatedAt: AT },
  ].map((d) => ({ ...d, content: { title: "Migraine" } as RecordContent }));
  const acknowledged: unknown[] = [];
  let lostAnswers = 0;
  const active = (category: Entry["category"]) =>
    entries
      .filter((e) => e.category === category && !entries.some((x) => x.replaces === e.id))
      .map(
        (e) =>
          ({
            ...e,
            recordId: e.replaces ?? e.id,
            versionId: e.id,
            labels: [],
            signedOffAt: AT,
          }) as unknown as ActiveRecord,
      );
  const summary = () =>
    ({
      subject: maya,
      problems: active("conditions"),
      medications: [],
      allergies: [],
      noKnownAllergies: true,
      latestVitals: null,
      recentResults: active("results"),
      retractions: [],
    }) as unknown as ClinicalSummary;
  const chart = () =>
    ({
      patient: {
        subject: maya,
        displayName: "Maya Day",
        birthDate: "1990-07-05",
        linked: false,
        deviceRevokedAt: null,
      },
      records: entries.map((e) => ({
        header: {
          body: {
            recordId: e.replaces ?? e.id,
            versionId: e.id,
            previousVersionId: e.replaces ?? null,
            subject: maya,
            category: e.category,
            labels: [],
            author: e.reportedBy ?? { clinicianId: "clin-brandt", role: "physician" },
            signedOffAt: AT,
          },
        },
        content: { title: e.title, interprets: e.interprets },
      })),
      recordStatuses: [],
      drafts,
      received: [],
      grants: [],
      manifest: null,
      requests: [],
      resultReviews: reviews,
      followUps: [],
      resultHolds: [],
      unreleased: entries.flatMap((e) =>
        e.releaseAt ? [{ recordId: e.id, versionId: e.id, releaseAt: e.releaseAt }] : [],
      ),
      summary: summary(),
    }) as unknown as Chart;
  return {
    /** What another clinician signs meanwhile. */
    add: (e: Entry) => {
      entries = [...entries, e];
    },
    review: (r: Partial<ResultReview>) => {
      reviews = [...reviews, r as ResultReview];
    },
    /** What each acknowledgement sent. */
    acknowledged,
    loseAnswers: (n: number) => {
      lostAnswers = n;
    },
    /** The saved draft, now an interpretation of an outside report. */
    interpret: (interprets: RecordContent["interprets"]) => {
      drafts = drafts.map((d) => ({
        ...d,
        category: "results",
        content: { ...d.content, interprets } as RecordContent,
      }));
    },
    api: {
      clinician: {
        chart: async () => {
          node.views.push("chart");
          return chart();
        },
        signOffDraft: async () => {
          drafts = [];
          entries = [...entries, { id: "migraine", category: "conditions", title: "Migraine" }];
        },
      },
      encounters: {
        clinicalSummary: async () => {
          node.views.push("clinical-summary");
          return summary();
        },
        listForPatient: async () => ({ encounters: [] }),
        retractRecord: async ({ params }: { params: { recordId: string } }) => {
          entries = entries.filter((e) => e.id !== params.recordId);
        },
        releaseResult: async () => {
          entries = entries.map(({ releaseAt: _, ...e }) => e);
        },
      },
      reports: {
        acknowledge: async ({ params, payload }: { params: { id: string }; payload: unknown }) => {
          acknowledged.push(payload);
          if (acknowledged.length <= lostAnswers) throw new Error("No answer");
          reviews = reviews.map((r) =>
            r.id === params.id
              ? { ...r, open: false, reviewed: { by: { displayName: "Dr. Cover" } as StaffRef, at: AT } }
              : r,
          );
        },
      },
      practice: {
        careTeam: async () => ({
          staff: [
            { clinicianId: "clin-okafor", displayName: "Dr. Okafor", role: "physician" },
            { clinicianId: "clin-silva", displayName: "Tomas Silva", role: "nurse" },
          ],
        }),
      },
      terminology: { clinicalSettings: async () => ({ unitSystem: "metric" }) },
    },
  };
}

let container: HTMLElement;
let unmount: () => Promise<void>;
let server: ReturnType<typeof clinic>;

async function open(search: ChartSearch = {}) {
  node.search = search;
  const root = createRoot(container);
  // Nothing refetches because of its age: only an invalidation updates the page.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  const show = () =>
    root.render(
      <QueryClientProvider client={client}>
        <PatientChart subject={maya} />
      </QueryClientProvider>,
    );
  node.navigated = show;
  unmount = async () => {
    await act(async () => root.unmount());
    client.clear();
  };
  await act(async () => show());
  await until(() => container.querySelector("[role=tabpanel]"));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // The record table renders only the rows that fit its height.
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  container = document.createElement("div");
  document.body.append(container);
  server = clinic();
  node.api = server.api;
  node.views = [];
  const draft = new DraftAutosaver({
    save: async () => ({ id: "unused", revision: "r1" as never }),
    isTransient: () => false,
    describe: String,
  });
  node.session = {
    session: {
      clinician: { id: "clin-okafor", displayName: "Dr. Okafor", role: "physician", organization: { name: "Clinic" } },
    },
    workspace: { draft: () => draft },
  };
});
afterEach(async () => {
  await unmount();
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function until<T>(find: () => T | null | undefined | false): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const found = find();
    if (found) return found;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  }
  throw new Error(`Not found in: ${container.textContent}`);
}
const button = (label: string, within = "") =>
  until(() =>
    [...container.querySelectorAll<HTMLButtonElement>(`${within} button`)].find(
      (b) => b.textContent?.trim() === label && !b.disabled,
    ),
  );
const click = async (label: string, within?: string) => {
  const target = await button(label, within);
  await act(async () => target.click());
};
async function section(name: string) {
  const tab = await until(() =>
    [...container.querySelectorAll<HTMLElement>("[role=tab]")].find((x) => x.textContent?.startsWith(name)),
  );
  await act(async () => {
    tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  });
  await until(() => tab.getAttribute("aria-selected") === "true");
}
const enter = (element: HTMLElement | null | undefined, value: string, event: string) =>
  act(async () => {
    if (!element) throw new Error("No field");
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set?.call(element, value);
    element.dispatchEvent(new Event(event, { bubbles: true }));
  });
const card = (title: string) => container.querySelector(`section[aria-label="${title}"]`)?.textContent ?? "";

it("opens on Summary with one audited view of the patient", async () => {
  await open();
  // The first render that has the chart has the summary.
  expect(card("Active problems")).toContain("Asthma");
  expect(card("Recent results")).toContain("Lipid panel");
  expect(card("Allergies")).toContain("No known allergies recorded here");
  await until(() => card("Recent visits").includes("No visits yet."));
  expect(node.views).toEqual(["chart"]);

  await section("Notes");
  await section("Summary");
  expect(node.views).toEqual(["chart"]);
});

it("updates the summary on Refresh", async () => {
  await open();
  server.add({ id: "gout", category: "conditions", title: "Gout" });
  await click("Refresh");
  await until(() => card("Active problems").includes("Gout"));
  expect(node.views).toEqual(["chart", "chart"]);
});

const LAB: ExternalAuthor = {
  kind: "external",
  organization: "Tidewater Laboratory",
  source: { id: "s", name: "Bayside Exchange" },
  reportId: "R-1",
  status: "corrected",
  reportHash: "" as ExternalAuthor["reportHash"],
};

it("keeps a corrected result and the interpretation it outdates on top of the chart until a physician reviews it", async () => {
  const okafor = { displayName: "Dr. Okafor" } as StaffRef;
  const waiting = { recordId: "k1", dueAt: null, physician: okafor, escalated: false, reviewed: null } as never;
  server.add({ id: "k1", category: "results", title: "Potassium", reportedBy: LAB });
  const interprets = { recordId: "k1", versionId: "k1" } as RecordContent["interprets"];
  server.add({ id: "note", category: "results", title: "Low potassium", interprets });
  server.add({ id: "k2", category: "results", title: "Potassium", reportedBy: LAB, replaces: "k1" });
  server.review({
    ...(waiting as object),
    id: "r1",
    versionId: "k1" as never,
    reason: "reported",
    open: false,
    reviewed: { by: okafor, at: AT },
  });
  server.review({
    ...(waiting as object),
    id: "r2",
    versionId: "k2" as never,
    reason: "corrected",
    open: true,
    dueAt: AT,
    escalated: true,
  });
  await open();
  const panel = () => container.querySelector(".result-reviews")?.textContent ?? "";
  expect(panel()).toContain("1 result to review");
  expect(panel()).toContain("Corrected by the laboratory Urgent · overdue since");
  expect(panel()).toContain("Dr. Okafor reviewed what the laboratory reported before");
  expect(panel()).toContain("“Low potassium” was signed for what the laboratory reported before");
  expect(card("Recent results")).toContain("Based on an earlier report · needs re-review");

  await click("Acknowledge and close review");
  await until(() => panel() === "");
  expect(card("Recent results")).toContain("Reviewed by Dr. Cover");
  expect(card("Recent results")).toContain("Low potassiumBased on an earlier report");
  expect(card("Recent results")).not.toContain("needs re-review");
});

it("sends the same note and follow-up again after a lost answer", async () => {
  server.add({ id: "k1", category: "results", title: "Potassium", reportedBy: LAB });
  server.review({
    id: "r1",
    recordId: "k1" as never,
    versionId: "k1" as never,
    reason: "reported",
    dueAt: null,
    physician: null,
    open: true,
    reviewed: null,
  });
  server.loseAnswers(1);
  await open();
  const field = <T extends Element>(label: string) =>
    until(() =>
      [...container.querySelectorAll(".result-reviews label")]
        .find((l) => l.textContent?.startsWith(label))
        ?.querySelector<T & HTMLElement>("textarea, select, input"),
    );
  await enter(await field("Note to the patient"), " Your potassium is normal. ", "input");
  // This patient has no app, so a colleague tells them.
  await until(() => container.querySelector("option[value=clin-silva]"));
  await enter(await field("Who contacts the patient"), "clin-silva", "change");
  const assign = await field<HTMLInputElement>("Assign a follow-up");
  await act(async () => assign.click());
  await enter(await field("What to do"), "Book a repeat test", "input");
  await enter(await field("Due"), "2026-06-20", "input");

  await click("Acknowledge and close review", ".result-reviews");
  await until(() => container.querySelector(".result-reviews [role=alert]")?.textContent?.includes("No answer"));
  await click("Acknowledge and close review", ".result-reviews");
  await until(() => !container.querySelector(".result-reviews"));
  const sent = {
    note: { text: "Your potassium is normal.", contactOwnerId: "clin-silva" },
    followUp: { ownerId: "clin-okafor", instructions: "Book a repeat test", dueOn: "2026-06-20" },
  };
  expect(server.acknowledged).toEqual([sent, sent]);
});

it("shows who reported an outside result, and that no one here reviewed it", async () => {
  server.add({
    id: "potassium",
    category: "results",
    title: "Potassium",
    reportedBy: { ...LAB, status: "partial" },
  });
  await open();
  const origin =
    "No review recorded Partial result Reported by Tidewater Laboratory, received through Bayside Exchange";
  expect(card("Recent results")).toContain(origin);
  await section("Record");
  const row = await until(() => [...container.querySelectorAll("tr")].find((r) => r.textContent?.includes(origin)));
  expect(row.textContent).toContain("Filed ");
});

it("keeps the category of a draft that interprets an outside report", async () => {
  server.interpret({ recordId: "potassium", versionId: "potassium" } as RecordContent["interprets"]);
  await open();
  await section("Notes");
  const category = () => container.querySelector<HTMLSelectElement>("form select");
  expect(category()?.disabled).toBe(false);
  await click("Edit");
  await until(() => category()?.value === "results");
  expect(category()?.disabled).toBe(true);
});

it("shows a signed-off note in the summary", async () => {
  await open({ section: "notes" });
  await click("Sign off", ".rows");
  await until(() => !container.querySelector(".rows"));
  await section("Summary");
  await until(() => card("Active problems").includes("Migraine"));
});

it("drops a retracted record from the summary", async () => {
  await open({ section: "record" });
  await click("Correct or retract", "tr");
  const [action, reason] = await until(() => {
    const form = container.querySelector("form");
    return form && ([form.querySelector("select"), [...form.querySelectorAll("textarea")].at(-1)] as const);
  });
  await enter(action, "entered-in-error", "change");
  await enter(reason, "Never diagnosed", "input");
  await click("Confirm retraction");
  await until(() => !container.querySelector("form"));
  await section("Summary");
  await until(() => card("Active problems").includes("None recorded."));
});

it("clears the hold in the summary when the result is released from it", async () => {
  await open();
  expect(card("Recent results")).toContain("Not yet released to the patient");
  await click("Release now");
  await until(() => !card("Recent results").includes("Not yet released to the patient"));
  expect(card("Recent results")).toContain("Lipid panel");
});
