import { StatusBar } from "expo-status-bar";
import { Component, lazy, type ReactNode, Suspense, useState } from "react";
import { ActivityIndicator, Platform, StyleSheet, Text, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { Button, Card, colors, Muted, s } from "./ui";

// Start loading the wallet/crypto/Effect runtime chunk immediately while the shell paints.
const loadWalletApp = () => import("./WalletApp");
void loadWalletApp().catch(() => undefined);

interface BoundaryProps {
  readonly onRetry: () => void;
  readonly children: ReactNode;
}

class WalletLoadBoundary extends Component<BoundaryProps, { readonly failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  private readonly retry = () => {
    this.props.onRetry();
    this.setState({ failed: false });
  };

  override render() {
    if (!this.state.failed) return this.props.children;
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
            <Text style={s.title}>Could not load wallet</Text>
            <Muted>Check your connection and try again.</Muted>
            <Button kind="primary" label="Try again" onPress={this.retry} />
            {Platform.OS === "web" && typeof window !== "undefined" && (
              <Button label="Reload page" onPress={() => window.location.reload()} />
            )}
          </Card>
        </View>
      </SafeAreaView>
    );
  }
}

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
  const [WalletApp, setWalletApp] = useState(() => lazy(loadWalletApp));
  return (
    <SafeAreaProvider>
      <WalletLoadBoundary onRetry={() => setWalletApp(() => lazy(loadWalletApp))}>
        <Suspense fallback={<BootShell />}>
          <WalletApp />
        </Suspense>
      </WalletLoadBoundary>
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
