// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useWallet, WalletProvider } from "./WalletContext";
import type { OpenedWalletSession } from "./walletCustody";

const env = vi.hoisted(() => ({
  change: (_next: string) => {},
  sessions: [] as unknown[],
}));
vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: (_event: string, listener: typeof env.change) => {
      env.change = listener;
      return { remove() {} };
    },
  },
}));
vi.mock("@glanis/patient-core", () => ({ startSyncFiber: () => ({ stop: async () => {}, wake() {} }) }));
vi.mock("./walletStorage", () => ({
  createWalletCustody: () => ({
    encrypted: true,
    status: async () => ({ hasWallet: true, hasDmkEnvelope: true }),
    unlock: async () => env.sessions.shift(),
  }),
}));

function fakeSession(recoveryActivated: boolean, hasRecoveryCode: () => Promise<boolean>) {
  return {
    wallet: { isClosed: false, connections: () => [] },
    encrypted: true,
    recoveryEnvelopeNeedsRepair: false,
    recoveryActivated,
    hasRecoveryCode,
    lock: vi.fn(async () => {}),
  } as unknown as OpenedWalletSession;
}

function Notice() {
  const { recoveryActivated } = useWallet();
  return <p>{recoveryActivated ? "activation notice" : "no notice"}</p>;
}

it("keeps an interrupted-activation notice owed when the app backgrounds during session adoption", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let answer: (hasCode: boolean) => void = () => {};
  const interrupted = fakeSession(true, () => new Promise((resolve) => (answer = resolve)));
  const next = fakeSession(false, async () => true);
  env.sessions.push(interrupted, next);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <WalletProvider renderLocked={(gate) => <button type="button" onClick={() => void gate.unlock()} />}>
          <Notice />
        </WalletProvider>,
      );
    });
    // The first unlock is waiting on `hasRecoveryCode` when the app backgrounds: that session is discarded.
    await act(async () => env.change("background"));
    await act(async () => answer(true));
    expect(interrupted.lock).toHaveBeenCalled();
    await act(async () => env.change("active"));
    await act(async () => container.querySelector("button")?.click());
    // The next session read the already-recorded code id, so it reports no activation itself.
    expect(container.textContent).toBe("activation notice");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
