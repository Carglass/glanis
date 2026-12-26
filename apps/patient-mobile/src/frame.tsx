import { StatusBar } from "expo-status-bar";
import type { ReactNode } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Card, colors, Muted } from "./ui";

export function Frame(props: { devBanner: boolean; actions?: ReactNode; children: ReactNode }) {
  return (
    <SafeAreaView style={st.root}>
      <StatusBar style="dark" />
      {props.devBanner && (
        <View style={st.devBanner}>
          <Text style={st.devText}>Development build — wallet is not encrypted on this platform</Text>
        </View>
      )}
      <View style={st.header}>
        <View style={st.brand}>
          <View style={st.mark} />
          <Text style={st.brandText}>Glanis</Text>
        </View>
        {props.actions}
      </View>
      {props.children}
    </SafeAreaView>
  );
}

export function BootScreen({ devBanner, label }: { devBanner: boolean; label: string }) {
  return (
    <Frame devBanner={devBanner}>
      <View style={frameContent}>
        <Card>
          <View style={st.bootRow}>
            <ActivityIndicator color={colors.accent} />
            <Muted>{label}</Muted>
          </View>
        </Card>
      </View>
    </Frame>
  );
}

export const frameContent = { padding: 16, gap: 14 };

const st = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  devBanner: { backgroundColor: colors.warnSoft, paddingVertical: 6, paddingHorizontal: 12 },
  devText: { color: colors.warn, fontSize: 12, textAlign: "center" },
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
