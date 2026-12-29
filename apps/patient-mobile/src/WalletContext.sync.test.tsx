// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useWallet, WalletProvider } from "./WalletContext";

const calls = vi.hoisted(() => [] as string[]);
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
}));
vi.mock("@glanis/patient-core", () => ({
  startSyncFiber: () => ({ stop: async () => {}, wake: () => calls.push("wake") }),
}));
vi.mock("./walletStorage", () => ({
  createWalletCustody: () => ({
    encrypted: true,
    status: async () => ({ hasWallet: true, hasDmkEnvelope: true }),
    unlock: async () => ({
      wallet: { isClosed: false, connections: () => [], retryRefused: () => calls.push("retry refused") },
      hasRecoveryCode: async () => true,
      lock: async () => {},
    }),
  }),
}));

function SyncButton() {
  const { sync } = useWallet();
  return <button type="button" onClick={sync} />;
}

it("offers refused records again before the sync the patient asked for", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <WalletProvider renderLocked={() => null}>
          <SyncButton />
        </WalletProvider>,
      );
    });
    expect(calls).toEqual([]);
    await act(async () => container.querySelector("button")?.click());
    expect(calls).toEqual(["retry refused", "wake"]);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
