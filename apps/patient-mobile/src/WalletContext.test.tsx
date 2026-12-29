// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, expect, it, vi } from "vite-plus/test";
import { type LockGateState, useWallet, WalletProvider } from "./WalletContext";
import type { OpenedWalletSession, PickedBackupFile } from "./walletCustody";

const env = vi.hoisted(() => ({
  change: (_next: string) => {},
  unlock: async (): Promise<unknown> => undefined,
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
    status: async () => ({ hasDmkEnvelope: true }),
    unlock: () => env.unlock(),
  }),
}));

beforeAll(() => void vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterAll(() => void vi.unstubAllGlobals());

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
  env.unlock = async () => {
    throw new Error("Biometrics cancelled");
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<WalletProvider renderLocked={(gate) => <Gate gate={gate} />}>{null}</WalletProvider>);
    });
    for (let i = 0; i < 2; i++) {
      await act(async () => container.querySelector("button")?.click());
      expect(container.textContent).toBe("locked / backup.glnsbk / recovery code");
      await act(async () => env.change("background"));
      await act(async () => env.change("active"));
      expect(container.textContent).toBe("locked / backup.glnsbk / ");
    }
  } finally {
    await act(async () => root.unmount());
  }
});

function fakeSession(recoveryActivated: boolean, hasRecoveryCode: () => Promise<boolean>) {
  return {
    wallet: { isClosed: false, connections: () => [] },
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
  let answer: (hasCode: boolean) => void = () => {};
  const interrupted = fakeSession(true, () => new Promise((resolve) => (answer = resolve)));
  const next = fakeSession(false, async () => true);
  const sessions = [interrupted, next];
  env.unlock = async () => sessions.shift();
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
  }
});
