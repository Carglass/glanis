import { StatusBar } from "expo-status-bar";
import { useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { ActivityScreen } from "./screens/ActivityScreen";
import { RecordsScreen } from "./screens/RecordsScreen";
import { RequestsScreen } from "./screens/RequestsScreen";
import { SettingsScreen } from "./screens/SettingsScreen";
import { SharingScreen } from "./screens/SharingScreen";
import { colors } from "./ui";
import { useWallet, WalletProvider } from "./WalletContext";

const TABS = [
  { id: "records", label: "Records" },
  { id: "requests", label: "Requests" },
  { id: "sharing", label: "Sharing" },
  { id: "activity", label: "Activity" },
  { id: "settings", label: "Settings" },
] as const;
type TabId = (typeof TABS)[number]["id"];

export default function App() {
  return (
    <SafeAreaProvider>
      <WalletProvider fallback={<ActivityIndicator style={{ flex: 1 }} color={colors.accent} />}>
        <Shell />
      </WalletProvider>
    </SafeAreaProvider>
  );
}

function Shell() {
  const { wallet, encrypted, syncing, error, sync } = useWallet();
  const [tab, setTab] = useState<TabId>(() => (wallet.connections().length ? "records" : "settings"));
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
        <Pressable onPress={() => void sync()} accessibilityRole="button" accessibilityLabel="Sync now">
          <Text style={st.sync}>{syncing ? "Syncing…" : "Sync"}</Text>
        </Pressable>
      </View>
      {error && (
        <View style={st.error}>
          <Text style={st.errorText}>{error}</Text>
        </View>
      )}
      <ScrollView contentContainerStyle={st.content}>
        {tab === "records" && <RecordsScreen />}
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
    </SafeAreaView>
  );
}

const st = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  devBanner: { backgroundColor: colors.warnSoft, paddingVertical: 6, paddingHorizontal: 12 },
  devText: { color: colors.warn, fontSize: 12, textAlign: "center" },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  brand: { flexDirection: "row", alignItems: "center", gap: 8 },
  mark: { width: 18, height: 18, borderRadius: 6, backgroundColor: colors.accent },
  brandText: { fontSize: 18, fontWeight: "700", color: colors.text },
  sync: { color: colors.accent, fontWeight: "600", fontSize: 15 },
  error: { marginHorizontal: 16, backgroundColor: colors.dangerSoft, borderRadius: 10, padding: 10 },
  errorText: { color: colors.danger, fontSize: 13 },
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
