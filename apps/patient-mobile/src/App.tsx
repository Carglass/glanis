import { StatusBar } from "expo-status-bar";
import { lazy, Suspense } from "react";
import { ActivityIndicator, Platform, StyleSheet, Text, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { Card, colors, Muted } from "./ui";

// Start loading the wallet/crypto/Effect runtime chunk immediately while the shell paints.
const loadWalletApp = () => import("./WalletApp");
void loadWalletApp().catch(() => undefined);
const WalletApp = lazy(loadWalletApp);

function BootShell() {
  return (
    <SafeAreaView style={st.root}>
      <StatusBar style="dark" />
      {Platform.OS === "web" && (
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
            <Muted>Checking wallet…</Muted>
          </View>
        </Card>
      </View>
    </SafeAreaView>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <Suspense fallback={<BootShell />}>
        <WalletApp />
      </Suspense>
    </SafeAreaProvider>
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
  brand: { flexDirection: "row", alignItems: "center", gap: 8 },
  mark: { width: 18, height: 18, borderRadius: 6, backgroundColor: colors.accent },
  brandText: { fontSize: 18, fontWeight: "700", color: colors.text },
});
