import { type PatientWallet, type SyncFiberHandle, startSyncFiber } from "@glanis/patient-core";
import {
  createContext,
  Fragment,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AppState, type AppStateStatus } from "react-native";
import type { PickedBackupFile } from "./backupFileIo";
import {
  type BackupByteSource,
  DmkInvalidatedError,
  type ExportedBackupFile,
  type OpenedWalletSession,
  type PendingRecovery,
} from "./walletCustody";
import { createWalletCustody } from "./walletStorage";

export type LockPhase = "booting" | "locked" | "biometric-invalidated" | "unlocking" | "unlocked";

interface WalletContextValue {
  wallet: PatientWallet;
  encrypted: boolean;
  hasRecoveryCode: boolean;
  /** True when the local DMK recovery envelope failed verification/repair on unlock. */
  recoveryEnvelopeNeedsRepair: boolean;
  recoveryActivated: boolean;
  /** Bumps on every change so screens re-read the wallet. */
  revision: number;
  syncing: boolean;
  error: string | null;
  sync(): void;
  lock(): Promise<void>;
  prepareRecovery(): Promise<PendingRecovery | undefined>;
  confirmRecovery(pending: PendingRecovery): Promise<boolean>;
  repairRecoveryEnvelope(): Promise<boolean>;
  exportBackup(): Promise<ExportedBackupFile | undefined>;
  restoreFromBackup(source: BackupByteSource, recoveryCode: string): Promise<boolean>;
  /** Pending picked backup file kept above the auto-lock subtree so Android's picker lock preserves it. */
  pendingRestoreFile: PickedBackupFile | null;
  setPendingRestoreFile(file: PickedBackupFile | null): void;
  /** Runs a wallet action, then re-renders; errors are surfaced, not thrown. */
  run<T>(action: (w: PatientWallet) => Promise<T>): Promise<T | undefined>;
}

export interface LockGateState {
  phase: Exclude<LockPhase, "unlocked">;
  encrypted: boolean;
  hasWallet: boolean;
  hasDmkEnvelope: boolean;
  error: string | null;
  pendingRestoreFile: PickedBackupFile | null;
  setPendingRestoreFile(file: PickedBackupFile | null): void;
  unlock(): Promise<void>;
  unlockWithRecoveryCode(recoveryCode: string): Promise<void>;
  restoreWhileLocked(source: BackupByteSource, recoveryCode: string): Promise<void>;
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
  // A background event must also discard recovery input when the lock screen is already mounted.
  const [lockEpoch, setLockEpoch] = useState(0);
  const [phase, setPhase] = useState<LockPhase>("booting");
  const [session, setSession] = useState<OpenedWalletSession | null>(null);
  const [hasWallet, setHasWallet] = useState(false);
  const [hasDmkEnvelope, setHasDmkEnvelope] = useState(false);
  const [hasRecoveryCode, setHasRecoveryCode] = useState(false);
  const [recoveryEnvelopeNeedsRepair, setRecoveryEnvelopeNeedsRepair] = useState(false);
  const [recoveryActivated, setRecoveryActivated] = useState(false);
  const [revision, setRevision] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingRestoreFile, setPendingRestoreFile] = useState<PickedBackupFile | null>(null);

  const sessionRef = useRef<OpenedWalletSession | null>(null);
  const fiberRef = useRef<SyncFiberHandle | null>(null);
  const busyRef = useRef(false);
  // Unlock records an interrupted recovery-code activation in wallet metadata, so a session opened
  // that way and then discarded (lock or background mid-adoption) leaves its notice owed here
  // until a session is adopted in the foreground. In memory only: a process kill drops it.
  const pendingActivationRef = useRef(false);
  // Monotonic custody epoch: incremented on every lock, background event, or unmount so an
  // in-flight unlock/restore that finishes late is immediately locked and discarded.
  const epochRef = useRef(0);
  const appStateRef = useRef<string>(AppState.currentState ?? "active");
  const isBackgrounded = useCallback(() => appStateRef.current === "background", []);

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

  const startSyncFor = useCallback((target: OpenedWalletSession) => {
    if (fiberRef.current || target.wallet.isClosed || appStateRef.current === "background") return;
    const handle = startSyncFiber({
      intervalMs: SYNC_INTERVAL_MS,
      backoffInitialMs: SYNC_BACKOFF_INITIAL_MS,
      backoffMaxMs: SYNC_BACKOFF_MAX_MS,
      sync: async () => {
        if (busyRef.current || target.wallet.isClosed || appStateRef.current === "background") return;
        const hasActive = target.wallet.connections().some((c) => c.status === "active");
        if (!hasActive) return;
        busyRef.current = true;
        try {
          await target.wallet.sync();
        } finally {
          busyRef.current = false;
        }
      },
      onStart: () => {
        if (target.wallet.connections().some((c) => c.status === "active")) setSyncing(true);
      },
      onSuccess: () => {
        setSyncing(false);
        setError(null);
        setRevision((r) => r + 1);
      },
      onError: (e) => {
        setSyncing(false);
        if (!target.wallet.isClosed) {
          setError(e instanceof Error ? e.message : String(e));
          setRevision((r) => r + 1);
        }
      },
    });
    fiberRef.current = handle;
  }, []);

  /**
   * Locks immediately with zero grace timer: invalidates any pending unlock/restore,
   * interrupts the sync fiber, closes the wallet & SQLCipher database, and wipes keys from memory.
   */
  const lock = useCallback(async () => {
    setLockEpoch(++epochRef.current);
    const active = sessionRef.current;
    sessionRef.current = null;
    setSession(null);
    setRecoveryEnvelopeNeedsRepair(false);
    setSyncing(false);
    setPhase("locked");
    await Promise.all([stopSync(), active?.lock()]);
    await refreshStatus().catch(() => undefined);
  }, [refreshStatus, stopSync]);

  /** Adopts a newly opened session only if its custody epoch is still active and app is not backgrounded. */
  const adoptSessionIfCurrent = useCallback(
    async (opened: OpenedWalletSession, opEpoch: number): Promise<boolean> => {
      const discard = async () => {
        if (opened.recoveryActivated) pendingActivationRef.current = true;
        await opened.lock().catch(() => undefined);
      };
      if (opEpoch !== epochRef.current || isBackgrounded()) {
        await discard();
        return false;
      }
      let hasRec: boolean;
      try {
        hasRec = await opened.hasRecoveryCode();
      } catch (e) {
        await discard();
        throw e;
      }
      if (opEpoch !== epochRef.current || isBackgrounded()) {
        await discard();
        return false;
      }
      sessionRef.current = opened;
      setSession(opened);
      setHasRecoveryCode(hasRec);
      setRecoveryActivated(opened.recoveryActivated || pendingActivationRef.current);
      pendingActivationRef.current = false;
      setRecoveryEnvelopeNeedsRepair(opened.recoveryEnvelopeNeedsRepair);
      setError(null);
      setPhase("unlocked");
      setRevision((r) => r + 1);
      await refreshStatus().catch(() => undefined);
      return true;
    },
    [isBackgrounded, refreshStatus],
  );

  const unlock = useCallback(async () => {
    if (appStateRef.current === "background") return;
    const opEpoch = ++epochRef.current;
    setPhase((prev) => (prev === "booting" ? prev : "unlocking"));
    setError(null);
    try {
      const opened = await custody.unlock();
      await adoptSessionIfCurrent(opened, opEpoch);
    } catch (e) {
      if (opEpoch !== epochRef.current) return;
      await refreshStatus().catch(() => undefined);
      if (opEpoch !== epochRef.current) return;
      if (e instanceof DmkInvalidatedError) {
        setError(e.message);
        setPhase("biometric-invalidated");
      } else {
        setError((e instanceof Error ? e.message : String(e)) || "Could not unlock wallet");
        setPhase("locked");
      }
    }
  }, [adoptSessionIfCurrent, custody, refreshStatus]);

  const unlockWithRecoveryCode = useCallback(
    async (recoveryCode: string) => {
      if (appStateRef.current === "background") return;
      const opEpoch = ++epochRef.current;
      setPhase("unlocking");
      setError(null);
      try {
        const opened = await custody.unlockWithRecoveryCode(recoveryCode);
        await adoptSessionIfCurrent(opened, opEpoch);
      } catch (e) {
        if (opEpoch !== epochRef.current) return;
        await refreshStatus().catch(() => undefined);
        if (opEpoch !== epochRef.current) return;
        setError((e instanceof Error ? e.message : String(e)) || "Invalid recovery code");
        setPhase((prev) => (prev === "unlocking" ? "biometric-invalidated" : prev));
      }
    },
    [adoptSessionIfCurrent, custody, refreshStatus],
  );

  const restoreWhileLocked = useCallback(
    async (source: BackupByteSource, recoveryCode: string) => {
      if (appStateRef.current === "background") return;
      const opEpoch = ++epochRef.current;
      setPhase("unlocking");
      setError(null);
      try {
        const opened = await custody.restoreWhileLocked(source, recoveryCode);
        // The restored wallet replaced the one an owed activation notice was about.
        pendingActivationRef.current = false;
        const adopted = await adoptSessionIfCurrent(opened, opEpoch);
        if (adopted) setPendingRestoreFile(null);
      } catch (e) {
        if (opEpoch !== epochRef.current) return;
        await refreshStatus().catch(() => undefined);
        if (opEpoch !== epochRef.current) return;
        setError((e instanceof Error ? e.message : String(e)) || "Backup restore failed");
        setPhase("locked");
      }
    },
    [adoptSessionIfCurrent, custody, refreshStatus],
  );

  // Initial unlock on mount (first launch creates DMK; returning launch prompts biometrics on native).
  useEffect(() => {
    let active = true;
    void (async () => {
      await refreshStatus().catch(() => undefined);
      if (active && appStateRef.current !== "background") await unlock();
    })();
    return () => {
      active = false;
      epochRef.current++;
      const current = sessionRef.current;
      sessionRef.current = null;
      void Promise.all([stopSync(), current?.lock()]);
    };
  }, [refreshStatus, stopSync, unlock]);

  // Immediate auto-lock on background transition with ZERO grace timer.
  // Bumps epoch even if no session is open yet so in-flight unlock/restore calls close on arrival.
  useEffect(() => {
    const onAppStateChange = (next: AppStateStatus) => {
      appStateRef.current = next;
      if (next === "background") {
        void lock();
      } else if (next === "active" && sessionRef.current) {
        startSyncFor(sessionRef.current);
        fiberRef.current?.wake();
      }
    };
    const sub = AppState.addEventListener("change", onAppStateChange);
    return () => sub.remove();
  }, [lock, startSyncFor]);

  // Effect sync fiber: runs ONLY while unlocked and not backgrounded; stops immediately on lock.
  useEffect(() => {
    if (!session) return;
    startSyncFor(session);
    return () => {
      void stopSync();
    };
  }, [session, startSyncFor, stopSync]);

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
    // The patient asked: also offer the records a clinic refused a moment ago.
    sessionRef.current?.wallet.retryRefused();
    if (sessionRef.current && !fiberRef.current) startSyncFor(sessionRef.current);
    fiberRef.current?.wake();
  }, [startSyncFor]);

  const prepareRecovery = useCallback(async () => {
    const current = sessionRef.current;
    if (!current) return;
    setSyncing(true);
    try {
      const pending = await current.prepareRecovery();
      setError(null);
      return pending;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    } finally {
      setSyncing(false);
    }
  }, []);

  const confirmRecovery = useCallback(
    async (pending: PendingRecovery) => {
      if (!sessionRef.current) {
        pending.discard();
        return false;
      }
      setSyncing(true);
      try {
        await pending.commit();
        setHasRecoveryCode(true);
        setRecoveryEnvelopeNeedsRepair(false);
        setError(null);
        await refreshStatus().catch(() => undefined);
        setRevision((r) => r + 1);
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        setSyncing(false);
      }
    },
    [refreshStatus],
  );

  const repairRecoveryEnvelope = useCallback(async () => {
    const current = sessionRef.current;
    if (!current || current.wallet.isClosed) return false;
    setSyncing(true);
    try {
      const ok = await current.repairRecoveryEnvelope();
      if (sessionRef.current === current) {
        setRecoveryEnvelopeNeedsRepair(!ok);
        if (ok) {
          setError(null);
          await refreshStatus().catch(() => undefined);
        } else {
          setError(
            "Could not repair local recovery envelope. Check available device storage and try again, or export an encrypted backup.",
          );
        }
      }
      return ok;
    } catch (e) {
      if (sessionRef.current === current) {
        setRecoveryEnvelopeNeedsRepair(true);
        setError(e instanceof Error ? e.message : String(e));
      }
      return false;
    } finally {
      setSyncing(false);
    }
  }, [refreshStatus]);

  const exportBackup = useCallback(async () => {
    const current = sessionRef.current;
    if (!current) return;
    setSyncing(true);
    try {
      const res = await current.exportBackupFile();
      if (sessionRef.current !== current || current.wallet.isClosed) return;
      setError(null);
      setRevision((r) => r + 1);
      return res;
    } catch (e) {
      if (sessionRef.current === current) setError(e instanceof Error ? e.message : String(e));
      return;
    } finally {
      if (sessionRef.current === current) setSyncing(false);
    }
  }, []);

  const restoreFromBackup = useCallback(
    async (source: BackupByteSource, recoveryCode: string) => {
      const current = sessionRef.current;
      if (!current || appStateRef.current === "background") return false;
      const opEpoch = ++epochRef.current;
      setSyncing(true);
      try {
        await stopSync();
        const nextSession = await current.restoreFromBackup(source, recoveryCode);
        const adopted = await adoptSessionIfCurrent(nextSession, opEpoch);
        if (adopted) setPendingRestoreFile(null);
        return adopted;
      } catch (e) {
        if (opEpoch === epochRef.current) {
          if (current.wallet.isClosed) await lock();
          setError(e instanceof Error ? e.message : String(e));
          // Resume sync on the surviving session when restore fails (wrong code / corrupt file).
          if (sessionRef.current === current && !current.wallet.isClosed) {
            startSyncFor(current);
          }
        }
        return false;
      } finally {
        setSyncing(false);
      }
    },
    [adoptSessionIfCurrent, lock, startSyncFor, stopSync],
  );

  const contextValue = useMemo<WalletContextValue | null>(
    () =>
      session
        ? {
            wallet: session.wallet,
            encrypted: session.encrypted,
            hasRecoveryCode,
            recoveryEnvelopeNeedsRepair,
            recoveryActivated,
            revision,
            syncing,
            error,
            sync,
            lock,
            prepareRecovery,
            confirmRecovery,
            repairRecoveryEnvelope,
            exportBackup,
            restoreFromBackup,
            pendingRestoreFile,
            setPendingRestoreFile,
            run,
          }
        : null,
    [
      session,
      hasRecoveryCode,
      recoveryEnvelopeNeedsRepair,
      recoveryActivated,
      revision,
      syncing,
      error,
      sync,
      lock,
      prepareRecovery,
      confirmRecovery,
      repairRecoveryEnvelope,
      exportBackup,
      restoreFromBackup,
      pendingRestoreFile,
      run,
    ],
  );

  if (phase !== "unlocked" || !contextValue) {
    return (
      <Fragment key={lockEpoch}>
        {renderLocked({
          phase: phase === "unlocked" ? "locked" : phase,
          encrypted: custody.encrypted,
          hasWallet,
          hasDmkEnvelope,
          error,
          pendingRestoreFile,
          setPendingRestoreFile,
          unlock,
          unlockWithRecoveryCode,
          restoreWhileLocked,
        })}
      </Fragment>
    );
  }

  return <Ctx.Provider value={contextValue}>{children}</Ctx.Provider>;
}
