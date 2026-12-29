// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ActivityScreen } from "./ActivityScreen";

const env = vi.hoisted(() => ({ rejected: undefined as unknown }));
vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}));
vi.mock("../ui", () => ({
  Card: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  Muted: ({ children }: { children: ReactNode }) => <small>{children}</small>,
  formatDateTime: (at: string) => at,
  s: {},
}));
vi.mock("../WalletContext", () => ({
  useWallet: () => ({
    revision: 0,
    wallet: {
      connections: () => [],
      checkpoints: () => [],
      activity: () => [
        {
          organizationId: "org-northside",
          seq: 1,
          type: "delivery-rejected",
          at: "2026-06-01T09:00:00.000Z",
          actor: { kind: "patient", id: "p" },
          details: { grantId: "g", rejected: env.rejected },
        },
      ],
    },
  }),
}));

const TWO_CHARTS =
  "The clinic could not add records you shared because it already holds them in another chart. It may have two charts for you. Ask the clinic to check.";
const OUTSIDE = "The clinic refused records outside your grant";
const UNVERIFIED = "The clinic refused records because it could not verify them";
const refusal = (...reasons: string[]) => ({ versionId: "v", reasons });

it.each([
  ["a second chart", [refusal("version-held-for-another-patient")], TWO_CHARTS],
  ["a category outside the grant", [refusal("category-not-granted")], OUTSIDE],
  ["a sensitive label outside the grant", [refusal("sensitivity-not-granted")], OUTSIDE],
  ["an unverified record", [refusal("record-signature-invalid", "subject-chain-invalid")], UNVERIFIED],
  ["a withdrawn record", [refusal("record-retracted")], "The clinic refused records that were corrected or withdrawn"],
  [
    "records refused for different reasons",
    [refusal("version-held-for-another-patient"), refusal("category-not-granted"), refusal("category-not-granted")],
    `${TWO_CHARTS}\n${OUTSIDE}`,
  ],
  ["an unknown reason", [refusal("something-new")], "The clinic refused records from your device"],
  ["missing details", undefined, "The clinic refused records from your device"],
])("explains %s on the Activity screen", async (_case, rejected, text) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  env.rejected = rejected;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ActivityScreen />));
    expect(container.querySelector("section:last-of-type p")?.textContent).toBe(text);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
