import { PatientWallet } from "@glanis/patient-core";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from "react";
import { createWalletStorage } from "./walletStorage";

interface WalletContextValue {
  wallet: PatientWallet;
  encrypted: boolean;
  /** Bumps on every change so screens re-read the wallet. */
  revision: number;
  syncing: boolean;
  error: string | null;
  sync(): Promise<void>;
  /** Runs a wallet action, then re-renders; errors are surfaced, not thrown. */
  run<T>(action: (w: PatientWallet) => Promise<T>): Promise<T | undefined>;
}

const Ctx = createContext<WalletContextValue | null>(null);

export function useWallet(): WalletContextValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("WalletProvider missing");
  return v;
}

const SYNC_INTERVAL_MS = 15_000;

export function WalletProvider({ children, fallback }: { children: ReactNode; fallback: ReactNode }) {
  const [state, setState] = useState<{ wallet: PatientWallet; encrypted: boolean } | null>(null);
  const [revision, setRevision] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);

  useEffect(() => {
    const { storage, encrypted } = createWalletStorage();
    PatientWallet.open(storage).then(
      (wallet) => setState({ wallet, encrypted }),
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  }, []);

  const run = useCallback(
    async <T,>(action: (w: PatientWallet) => Promise<T>): Promise<T | undefined> => {
      if (!state) return undefined;
      setSyncing(true);
      try {
        const result = await action(state.wallet);
        setError(null);
        return result;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return undefined;
      } finally {
        setSyncing(false);
        setRevision((r) => r + 1);
      }
    },
    [state],
  );

  const sync = useCallback(async () => {
    if (busy.current || !state || state.wallet.connections().length === 0) return;
    busy.current = true;
    await run((w) => w.sync());
    busy.current = false;
  }, [run, state]);

  useEffect(() => {
    if (!state) return;
    void sync();
    const t = setInterval(() => void sync(), SYNC_INTERVAL_MS);
    return () => clearInterval(t);
  }, [state, sync]);

  if (!state) return <>{fallback}</>;
  return (
    <Ctx.Provider value={{ wallet: state.wallet, encrypted: state.encrypted, revision, syncing, error, sync, run }}>
      {children}
    </Ctx.Provider>
  );
}
