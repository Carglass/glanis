import { type PatientWallet, type SyncFiberHandle, startSyncFiber } from "@glanis/patient-core";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AppState, type AppStateStatus } from "react-native";
import { DmkInvalidatedError, type ExportedBackupFile, type OpenedWalletSession } from "./walletCustody";
import { createWalletCustody } from "./walletStorage";

export type LockPhase = "booting" | "locked" | "biometric-invalidated" | "unlocking" | "unlocked";

interface WalletContextValue {
  wallet: PatientWallet;
  encrypted: boolean;
  hasRecoveryCode: boolean;
  /** Bumps on every change so screens re-read the wallet. */
  revision: number;
  syncing: boolean;
  error: string | null;
  sync(): void;
  lock(): Promise<void>;
  setupOrRotateRecovery(): Promise<{ readonly recoveryCode: string; readonly createdAt: string } | undefined>;
  exportBackup(): Promise<ExportedBackupFile | undefined>;
  restoreFromBackup(bytes: Uint8Array, recoveryCode: string): Promise<boolean>;
  /** Runs a wallet action, then re-renders; errors are surfaced, not thrown. */
  run<T>(action: (w: PatientWallet) => Promise<T>): Promise<T | undefined>;
}

export interface LockGateState {
  phase: Exclude<LockPhase, "unlocked">;
  encrypted: boolean;
  hasWallet: boolean;
  hasDmkEnvelope: boolean;
  error: string | null;
  unlock(): Promise<void>;
  unlockWithRecoveryCode(recoveryCode: string): Promise<void>;
  restoreWhileLocked(bytes: Uint8Array, recoveryCode: string): Promise<void>;
}

const Ctx = createContext<WalletContextValue | null>(null);

export function useWallet(): WalletContextValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("WalletProvider missing");
  return v;
}

const SYNC_INTERVAL_MS = 15_000;
const SYNC_BACKOFF_INITIAL_MS = 2_000;
const SYNC_BACKOFF_MAX_MS = 120_000;

export function WalletProvider({
  children,
  renderLocked,
}: {
  children: ReactNode;
  renderLocked: (gate: LockGateState) => ReactNode;
}) {
  const custody = useMemo(() => createWalletCustody(), []);
  const [phase, setPhase] = useState<LockPhase>("booting");
  const [session, setSession] = useState<OpenedWalletSession | null>(null);
  const [hasWallet, setHasWallet] = useState(false);
  const [hasDmkEnvelope, setHasDmkEnvelope] = useState(false);
  const [hasRecoveryCode, setHasRecoveryCode] = useState(false);
  const [revision, setRevision] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sessionRef = useRef<OpenedWalletSession | null>(null);
  const fiberRef = useRef<SyncFiberHandle | null>(null);
  const busyRef = useRef(false);

  const refreshStatus = useCallback(async () => {
    const st = await custody.status();
    setHasWallet(st.hasWallet);
    setHasDmkEnvelope(st.hasDmkEnvelope);
  }, [custody]);

  const stopSync = useCallback(async () => {
    const f = fiberRef.current;
    fiberRef.current = null;
    if (f) await f.stop();
  }, []);

  /**
   * Locks immediately with zero grace timer (ADR-0010 §2): interrupts the sync fiber, closes the
   * wallet & SQLCipher database, and wipes the DMK and derived keys from memory.
   */
  const lock = useCallback(async () => {
    const active = sessionRef.current;
    sessionRef.current = null;
    setSession(null);
    setSyncing(false);
    setPhase("locked");
    await stopSync();
    if (active) await active.lock();
    await refreshStatus().catch(() => undefined);
  }, [refreshStatus, stopSync]);

  const adoptSession = useCallback(
    async (opened: OpenedWalletSession) => {
      sessionRef.current = opened;
      setSession(opened);
      setHasRecoveryCode(await opened.hasRecoveryCode());
      setError(null);
      setPhase("unlocked");
      setRevision((r) => r + 1);
      await refreshStatus().catch(() => undefined);
    },
    [refreshStatus],
  );

  const unlock = useCallback(async () => {
    setPhase("unlocking");
    setError(null);
    try {
      const opened = await custody.unlock();
      await adoptSession(opened);
    } catch (e) {
      await refreshStatus().catch(() => undefined);
      if (e instanceof DmkInvalidatedError) {
        setError(e.message);
        setPhase("biometric-invalidated");
      } else {
        setError((e instanceof Error ? e.message : String(e)) || "Could not unlock wallet");
        setPhase("locked");
      }
    }
  }, [adoptSession, custody, refreshStatus]);

  const unlockWithRecoveryCode = useCallback(
    async (recoveryCode: string) => {
      setPhase("unlocking");
      setError(null);
      try {
        const opened = await custody.unlockWithRecoveryCode(recoveryCode);
        await adoptSession(opened);
      } catch (e) {
        await refreshStatus().catch(() => undefined);
        setError((e instanceof Error ? e.message : String(e)) || "Invalid recovery code");
        setPhase((prev) => (prev === "unlocking" ? "biometric-invalidated" : prev));
      }
    },
    [adoptSession, custody, refreshStatus],
  );

  const restoreWhileLocked = useCallback(
    async (bytes: Uint8Array, recoveryCode: string) => {
      setPhase("unlocking");
      setError(null);
      try {
        const opened = await custody.restoreWhileLocked(bytes, recoveryCode);
        await adoptSession(opened);
      } catch (e) {
        await refreshStatus().catch(() => undefined);
        setError((e instanceof Error ? e.message : String(e)) || "Backup restore failed");
        setPhase("locked");
      }
    },
    [adoptSession, custody, refreshStatus],
  );

  // Initial unlock on mount (first launch creates DMK; returning launch prompts biometrics on native).
  useEffect(() => {
    let active = true;
    void (async () => {
      await refreshStatus().catch(() => undefined);
      if (active) await unlock();
    })();
    return () => {
      active = false;
      const current = sessionRef.current;
      sessionRef.current = null;
      void stopSync().then(() => current?.lock());
    };
  }, [refreshStatus, stopSync, unlock]);

  // Immediate auto-lock on background transition with ZERO grace timer (ADR-0010 §2).
  // iOS system sheets only enter "inactive", not "background", so they do not lock prematurely.
  useEffect(() => {
    const onAppStateChange = (next: AppStateStatus) => {
      if (next === "background") {
        if (sessionRef.current) void lock();
      } else if (next === "active") {
        fiberRef.current?.wake();
      }
    };
    const sub = AppState.addEventListener("change", onAppStateChange);
    return () => sub.remove();
  }, [lock]);

  // Effect sync fiber: runs ONLY while unlocked; backs off exponentially on failure, pauses immediately on lock.
  useEffect(() => {
    if (!session) return;
    const handle = startSyncFiber({
      intervalMs: SYNC_INTERVAL_MS,
      backoffInitialMs: SYNC_BACKOFF_INITIAL_MS,
      backoffMaxMs: SYNC_BACKOFF_MAX_MS,
      sync: async () => {
        if (busyRef.current || session.wallet.isClosed) return;
        const hasActive = session.wallet.connections().some((c) => c.status === "active");
        if (!hasActive) return;
        busyRef.current = true;
        try {
          await session.wallet.sync();
        } finally {
          busyRef.current = false;
        }
      },
      onStart: () => {
        if (session.wallet.connections().some((c) => c.status === "active")) setSyncing(true);
      },
      onSuccess: () => {
        setSyncing(false);
        setError(null);
        setRevision((r) => r + 1);
      },
      onError: (e) => {
        setSyncing(false);
        if (!session.wallet.isClosed) {
          setError(e instanceof Error ? e.message : String(e));
          setRevision((r) => r + 1);
        }
      },
    });
    fiberRef.current = handle;
    return () => {
      if (fiberRef.current === handle) fiberRef.current = null;
      void handle.stop();
    };
  }, [session]);

  const run = useCallback(async <T,>(action: (w: PatientWallet) => Promise<T>): Promise<T | undefined> => {
    const current = sessionRef.current;
    if (!current || current.wallet.isClosed) return undefined;
    setSyncing(true);
    try {
      const result = await action(current.wallet);
      setError(null);
      return result;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return undefined;
    } finally {
      setSyncing(false);
      setRevision((r) => r + 1);
    }
  }, []);

  const sync = useCallback(() => {
    fiberRef.current?.wake();
  }, []);

  const setupOrRotateRecovery = useCallback(async () => {
    const current = sessionRef.current;
    if (!current) return undefined;
    setSyncing(true);
    try {
      const res = await current.setupOrRotateRecovery();
      setHasRecoveryCode(true);
      setError(null);
      await refreshStatus().catch(() => undefined);
      setRevision((r) => r + 1);
      return res;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return undefined;
    } finally {
      setSyncing(false);
    }
  }, [refreshStatus]);

  const exportBackup = useCallback(async () => {
    const current = sessionRef.current;
    if (!current) return undefined;
    setSyncing(true);
    try {
      const res = await current.exportBackupFile();
      setError(null);
      setRevision((r) => r + 1);
      return res;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return undefined;
    } finally {
      setSyncing(false);
    }
  }, []);

  const restoreFromBackup = useCallback(
    async (bytes: Uint8Array, recoveryCode: string) => {
      const current = sessionRef.current;
      if (!current) return false;
      setSyncing(true);
      try {
        await stopSync();
        const nextSession = await current.restoreFromBackup(bytes, recoveryCode);
        await adoptSession(nextSession);
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        setSyncing(false);
      }
    },
    [adoptSession, stopSync],
  );

  if (phase !== "unlocked" || !session) {
    return (
      <>
        {renderLocked({
          phase: phase === "unlocked" ? "locked" : phase,
          encrypted: custody.encrypted,
          hasWallet,
          hasDmkEnvelope,
          error,
          unlock,
          unlockWithRecoveryCode,
          restoreWhileLocked,
        })}
      </>
    );
  }

  return (
    <Ctx.Provider
      value={{
        wallet: session.wallet,
        encrypted: session.encrypted,
        hasRecoveryCode,
        revision,
        syncing,
        error,
        sync,
        lock,
        setupOrRotateRecovery,
        exportBackup,
        restoreFromBackup,
        run,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}
