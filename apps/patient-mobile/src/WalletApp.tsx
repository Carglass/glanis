import { recoveryBackupRequired } from "@glanis/patient-core";
import { StatusBar } from "expo-status-bar";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { pickBackupFile } from "./backupFileIo";
import { ActivityScreen } from "./screens/ActivityScreen";
import { AppointmentsScreen } from "./screens/AppointmentsScreen";
import { RecordsScreen } from "./screens/RecordsScreen";
import { RequestsScreen } from "./screens/RequestsScreen";
import { SettingsScreen } from "./screens/SettingsScreen";
import { SharingScreen } from "./screens/SharingScreen";
import { Button, Card, colors, Muted, s } from "./ui";
import { UnitsProvider } from "./units";
import { type LockGateState, useWallet, WalletProvider } from "./WalletContext";
import type { PendingRecovery } from "./walletCustody";

const TABS = [
  { id: "records", label: "Records" },
  { id: "visits", label: "Visits" },
  { id: "requests", label: "Requests" },
  { id: "sharing", label: "Sharing" },
  { id: "activity", label: "Activity" },
  { id: "settings", label: "Settings" },
] as const;
type TabId = (typeof TABS)[number]["id"];

export default function WalletApp() {
  return (
    <UnitsProvider>
      <WalletProvider renderLocked={(gate) => <LockGate gate={gate} />}>
        <Shell />
      </WalletProvider>
    </UnitsProvider>
  );
}

function LockGate({ gate }: { gate: LockGateState }) {
  const [recoveryCode, setRecoveryCode] = useState("");
  const [mode, setMode] = useState<"main" | "envelope" | "restore">(() => {
    if (gate.pendingRestoreFile) return "restore";
    return gate.phase === "biometric-invalidated" ? "envelope" : "main";
  });
  const [localError, setLocalError] = useState<string | null>(null);
  const prevPhaseRef = useRef(gate.phase);
  // Only select the envelope screen when transitioning into biometric-invalidated so explicit
  // Back / Restore navigation is always respected.
  useEffect(() => {
    if (gate.phase === "biometric-invalidated" && prevPhaseRef.current !== "biometric-invalidated") {
      setMode("envelope");
    }
    prevPhaseRef.current = gate.phase;
  }, [gate.phase]);
  useEffect(() => {
    if (gate.pendingRestoreFile) setMode("restore");
  }, [gate.pendingRestoreFile]);

  if (gate.phase === "booting" || gate.phase === "unlocking") {
    return (
      <SafeAreaView style={st.root}>
        <StatusBar style="dark" />
        {!gate.encrypted && (
          <View style={st.devBanner}>
            <Text style={st.devText}>Development build — wallet is not encrypted on this platform</Text>
          </View>
        )}
        <View style={st.header}>
          <View style={st.brand}>
            <View style={st.mark} />
            <Text style={st.brandText}>Glanis</Text>
          </View>
        </View>
        <View style={st.lockContent}>
          <Card>
            <View style={st.bootRow}>
              <ActivityIndicator color={colors.accent} />
              <Muted>{gate.phase === "booting" ? "Checking wallet…" : "Unlocking wallet…"}</Muted>
            </View>
          </Card>
        </View>
      </SafeAreaView>
    );
  }

  const pickedBackup = gate.pendingRestoreFile;
  const shownError = localError ?? gate.error;

  return (
    <SafeAreaView style={st.root}>
      <StatusBar style="dark" />
      {!gate.encrypted && (
        <View style={st.devBanner}>
          <Text style={st.devText}>Development build — wallet is not encrypted on this platform</Text>
        </View>
      )}
      <View style={st.header}>
        <View style={st.brand}>
          <View style={st.mark} />
          <Text style={st.brandText}>Glanis</Text>
        </View>
      </View>
      <ScrollView contentContainerStyle={st.lockContent}>
        {shownError && (
          <View style={st.error}>
            <Text style={st.errorText}>{shownError}</Text>
          </View>
        )}

        {mode === "main" && (
          <Card>
            <Text style={s.title}>Wallet locked</Text>
            <Muted>
              Your health records and keys are locked when Glanis moves to the background. Unlock with biometrics to
              continue.
            </Muted>
            <Button kind="primary" label="Unlock wallet" onPress={() => void gate.unlock()} />
            {gate.hasDmkEnvelope && <Button label="Unlock with recovery code" onPress={() => setMode("envelope")} />}
            <Button label="Restore from encrypted backup" onPress={() => setMode("restore")} />
          </Card>
        )}

        {mode === "envelope" && (
          <Card>
            <Text style={s.title}>Unlock with recovery code</Text>
            <Muted>
              If your device biometrics changed, enter the 52-character recovery code to unwrap your local device key
              without losing your wallet.
            </Muted>
            <TextInput
              style={s.input}
              secureTextEntry
              value={recoveryCode}
              onChangeText={setRecoveryCode}
              placeholder="XXXX-XXXX-XXXX-…"
              autoCapitalize="characters"
              autoCorrect={false}
              accessibilityLabel="Recovery code"
            />
            <Button
              kind="primary"
              label="Recover & unlock"
              disabled={recoveryCode.trim().length < 20}
              onPress={() => {
                setLocalError(null);
                setRecoveryCode("");
                void gate.unlockWithRecoveryCode(recoveryCode);
              }}
            />
            <Button
              label="Restore from encrypted backup"
              onPress={() => {
                setRecoveryCode("");
                setMode("restore");
              }}
            />
            <Button
              label="Back"
              onPress={() => {
                setRecoveryCode("");
                setMode("main");
              }}
            />
          </Card>
        )}

        {mode === "restore" && (
          <Card>
            <Text style={s.title}>Restore from encrypted backup</Text>
            <Muted>
              Choose a Glanis backup file (.glnsbk) and enter the recovery code that was active when it was made.
              Restoring verifies every chunk in a staging area before replacing the wallet.
            </Muted>
            <Button
              label={pickedBackup ? `Selected: ${pickedBackup.name}` : "Choose backup file"}
              onPress={() => {
                setLocalError(null);
                void pickBackupFile().then(
                  (f) => {
                    if (f) gate.setPendingRestoreFile(f);
                  },
                  (e: unknown) => setLocalError(e instanceof Error ? e.message : String(e)),
                );
              }}
            />
            <TextInput
              style={s.input}
              secureTextEntry
              value={recoveryCode}
              onChangeText={setRecoveryCode}
              placeholder="Recovery code (XXXX-XXXX-…)"
              autoCapitalize="characters"
              autoCorrect={false}
              accessibilityLabel="Backup recovery code"
            />
            <Button
              kind="primary"
              label="Restore wallet"
              disabled={!pickedBackup || recoveryCode.trim().length < 20}
              onPress={() => {
                if (!pickedBackup) return;
                setLocalError(null);
                setRecoveryCode("");
                void gate.restoreWhileLocked(pickedBackup.openSource(), recoveryCode);
              }}
            />
            <Button
              label="Back"
              onPress={() => {
                setRecoveryCode("");
                gate.setPendingRestoreFile(null);
                setMode("main");
              }}
            />
          </Card>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

function Shell() {
  const {
    wallet,
    encrypted,
    hasRecoveryCode,
    recoveryEnvelopeNeedsRepair,
    recoveryActivated,
    syncing,
    error,
    sync,
    lock,
    prepareRecovery,
    confirmRecovery,
    repairRecoveryEnvelope,
  } = useWallet();
  const [tab, setTab] = useState<TabId>(() => (wallet.connections().length ? "records" : "settings"));
  // Issue a 256-bit recovery code during wallet setup and commit ONLY after the
  // patient confirms saving it (so background auto-lock before confirmation never loses the code).
  const [pendingSetup, setPendingSetup] = useState<PendingRecovery | null>(null);
  const pending = wallet.pendingRequests().length;
  return (
    <SafeAreaView style={st.root}>
      <StatusBar style="dark" />
      {!encrypted && (
        <View style={st.devBanner}>
          <Text style={st.devText}>Development build — wallet is not encrypted on this platform</Text>
        </View>
      )}
      <View style={st.header}>
        <View style={st.brand}>
          <View style={st.mark} />
          <Text style={st.brandText}>Glanis</Text>
        </View>
        <View style={st.headerActions}>
          <Pressable onPress={() => sync()} accessibilityRole="button" accessibilityLabel="Sync now">
            <Text style={st.sync}>{syncing ? "Syncing…" : "Sync"}</Text>
          </Pressable>
          <Pressable onPress={() => void lock()} accessibilityRole="button" accessibilityLabel="Lock wallet">
            <Text style={st.lockBtn}>Lock</Text>
          </Pressable>
        </View>
      </View>
      {error && (
        <View style={st.error}>
          <Text style={st.errorText}>{error}</Text>
        </View>
      )}
      {recoveryActivated && recoveryBackupRequired(wallet.meta) && (
        <View style={st.warnBanner}>
          <Text style={st.warnText}>
            Your new recovery code is active. Keep the code you just saved and export a fresh backup in Settings. Older
            backups still need their original code.
          </Text>
        </View>
      )}
      {recoveryEnvelopeNeedsRepair && (
        <View style={st.warnBanner}>
          <Text style={st.warnText}>
            Local recovery envelope could not be verified or repaired. Unlocking with your recovery code if device
            biometrics change may be unavailable until repaired.
          </Text>
          <Pressable
            onPress={() => void repairRecoveryEnvelope()}
            disabled={syncing}
            accessibilityRole="button"
            accessibilityLabel="Retry recovery envelope repair"
          >
            <Text style={st.warnAction}>{syncing ? "Repairing…" : "Retry repair"}</Text>
          </Pressable>
        </View>
      )}
      {!hasRecoveryCode ? (
        <ScrollView contentContainerStyle={st.lockContent}>
          <Card>
            <Text style={s.title}>Set up your recovery code</Text>
            <Muted>
              Your 256-bit recovery code protects encrypted backups and unlocks your wallet if your device biometrics
              change. Glanis never stores this code — write it down or save it in a password manager before continuing.
            </Muted>
            {pendingSetup ? (
              <View style={s.notice}>
                <Text style={[s.noticeText, { fontWeight: "700", marginBottom: 4 }]}>
                  Save this recovery code now — it is shown only once:
                </Text>
                <Text selectable style={[s.body, { fontFamily: "monospace", letterSpacing: 0.5 }]}>
                  {pendingSetup.recoveryCode}
                </Text>
                <View style={{ marginTop: 10 }}>
                  <Button
                    kind="primary"
                    label={syncing ? "Saving…" : "I saved my recovery code"}
                    disabled={syncing}
                    onPress={() =>
                      void confirmRecovery(pendingSetup).then((ok) => {
                        if (!ok) pendingSetup.discard();
                        setPendingSetup(null);
                      })
                    }
                  />
                </View>
              </View>
            ) : (
              <Button
                kind="primary"
                label={syncing ? "Generating recovery code…" : "Generate recovery code"}
                disabled={syncing}
                onPress={() =>
                  void prepareRecovery().then((p) => {
                    if (p) setPendingSetup(p);
                  })
                }
              />
            )}
          </Card>
        </ScrollView>
      ) : (
        <>
          <ScrollView contentContainerStyle={st.content}>
            {tab === "records" && <RecordsScreen />}
            {tab === "visits" && <AppointmentsScreen />}
            {tab === "requests" && <RequestsScreen />}
            {tab === "sharing" && <SharingScreen />}
            {tab === "activity" && <ActivityScreen />}
            {tab === "settings" && <SettingsScreen />}
          </ScrollView>
          <View style={st.tabs} accessibilityRole="tablist">
            {TABS.map((t) => (
              <Pressable
                key={t.id}
                onPress={() => setTab(t.id)}
                style={st.tab}
                accessibilityRole="tab"
                accessibilityState={{ selected: tab === t.id }}
              >
                <View style={st.row}>
                  <Text style={[st.tabText, tab === t.id && st.tabOn]} numberOfLines={1}>
                    {t.label}
                  </Text>
                  {t.id === "requests" && pending > 0 && (
                    <View style={st.count} accessibilityLabel={`${pending} pending`}>
                      <Text style={st.countText}>{pending}</Text>
                    </View>
                  )}
                </View>
              </Pressable>
            ))}
          </View>
        </>
      )}
    </SafeAreaView>
  );
}

const st = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  devBanner: { backgroundColor: colors.warnSoft, paddingVertical: 6, paddingHorizontal: 12 },
  devText: { color: colors.warn, fontSize: 12, textAlign: "center" },
  lockContent: { padding: 16, gap: 14 },
  bootRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  headerActions: { flexDirection: "row", alignItems: "center", gap: 16 },
  brand: { flexDirection: "row", alignItems: "center", gap: 8 },
  mark: { width: 18, height: 18, borderRadius: 6, backgroundColor: colors.accent },
  brandText: { fontSize: 18, fontWeight: "700", color: colors.text },
  sync: { color: colors.accent, fontWeight: "600", fontSize: 15 },
  lockBtn: { color: colors.muted, fontWeight: "600", fontSize: 15 },
  error: { marginHorizontal: 16, backgroundColor: colors.dangerSoft, borderRadius: 10, padding: 10 },
  errorText: { color: colors.danger, fontSize: 13 },
  warnBanner: {
    marginHorizontal: 16,
    marginTop: 6,
    backgroundColor: colors.warnSoft,
    borderRadius: 10,
    padding: 10,
    gap: 6,
  },
  warnText: { color: colors.warn, fontSize: 13 },
  warnAction: { color: colors.accent, fontWeight: "700", fontSize: 13 },
  content: { padding: 16, paddingBottom: 32, gap: 12 },
  tabs: {
    flexDirection: "row",
    borderTopWidth: 1,
    borderTopColor: colors.border,
    backgroundColor: colors.surface,
  },
  tab: { flex: 1, paddingVertical: 12, alignItems: "center" },
  tabText: { fontSize: 13, color: colors.muted, fontWeight: "500" },
  tabOn: { color: colors.accent, fontWeight: "700" },
  row: { flexDirection: "row", alignItems: "center", gap: 4 },
  count: {
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: colors.danger,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 4,
  },
  countText: { color: "#fff", fontSize: 10, fontWeight: "700" },
});
