// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { PickedBackupFile } from "./backupFileIo";
import { type LockGateState, WalletProvider } from "./WalletContext";

const lifecycle = vi.hoisted(() => ({ change: (_next: string) => {} }));
vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: (_event: string, listener: typeof lifecycle.change) => {
      lifecycle.change = listener;
      return { remove() {} };
    },
  },
}));
vi.mock("./walletStorage", () => ({
  createWalletCustody: () => ({
    encrypted: true,
    status: async () => ({ hasWallet: true, hasDmkEnvelope: true }),
    unlock: async () => {
      throw new Error("Biometrics cancelled");
    },
  }),
}));

const file = { name: "backup.glnsbk", openSource: () => new Uint8Array() } satisfies PickedBackupFile;
function Gate({ gate }: { gate: LockGateState }) {
  const [secret, setSecret] = useState("");
  return (
    <button
      type="button"
      onClick={() => {
        gate.setPendingRestoreFile(file);
        setSecret("recovery code");
      }}
    >
      {gate.phase} / {gate.pendingRestoreFile?.name} / {secret}
    </button>
  );
}

it("clears lock-screen recovery input on every background transition while keeping the picked file", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<WalletProvider renderLocked={(gate) => <Gate gate={gate} />}>{null}</WalletProvider>);
    });
    for (let i = 0; i < 2; i++) {
      await act(async () => container.querySelector("button")?.click());
      expect(container.textContent).toBe("locked / backup.glnsbk / recovery code");
      await act(async () => lifecycle.change("background"));
      await act(async () => lifecycle.change("active"));
      expect(container.textContent).toBe("locked / backup.glnsbk / ");
    }
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
