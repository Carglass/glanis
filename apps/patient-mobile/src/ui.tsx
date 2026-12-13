import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native";

export const colors = {
  bg: "#f4f5f2",
  surface: "#ffffff",
  text: "#17201d",
  muted: "#5f6b66",
  border: "#dfe3e0",
  accent: "#0d7a63",
  accentSoft: "#e3f2ed",
  warn: "#8a5a00",
  warnSoft: "#fbf0d9",
  danger: "#b3261e",
  dangerSoft: "#fbe5e3",
  off: "#6b6f6d",
  offSoft: "#eceeed",
};

const dateTimeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

export const formatDateTime = (iso: string) => dateTimeFmt.format(new Date(iso));
/** A date-time, or a calendar date (`YYYY-MM-DD`) shown as that same day in every time zone. */
export const formatDate = (iso: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return dateFmt.format(m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(iso));
};

export function Card({ children, style }: { children: ReactNode; style?: ViewStyle }) {
  return <View style={[s.card, style]}>{children}</View>;
}

export function Title({ children }: { children: ReactNode }) {
  return <Text style={s.title}>{children}</Text>;
}

export function Muted({ children }: { children: ReactNode }) {
  return <Text style={s.muted}>{children}</Text>;
}

export function Badge({ children, tone = "off" }: { children: ReactNode; tone?: "ok" | "warn" | "off" | "danger" }) {
  const t = {
    ok: [colors.accentSoft, colors.accent],
    warn: [colors.warnSoft, colors.warn],
    off: [colors.offSoft, colors.off],
    danger: [colors.dangerSoft, colors.danger],
  }[tone];
  return (
    <View style={[s.badge, { backgroundColor: t[0] }]}>
      <Text style={[s.badgeText, { color: t[1] }]}>{children}</Text>
    </View>
  );
}

export function Button(props: {
  label: string;
  onPress: () => void;
  kind?: "primary" | "secondary" | "danger";
  disabled?: boolean;
}) {
  const kind = props.kind ?? "secondary";
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      disabled={props.disabled}
      style={({ pressed }) => [
        s.button,
        kind === "primary" && s.primary,
        kind === "danger" && s.danger,
        (pressed || props.disabled) && { opacity: 0.6 },
      ]}
    >
      <Text style={[s.buttonText, kind !== "secondary" && { color: "#fff" }]}>{props.label}</Text>
    </Pressable>
  );
}

export function Chip(props: { label: string; on: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: props.on }}
      onPress={props.onPress}
      style={[s.chip, props.on && s.chipOn]}
    >
      <Text style={[s.chipText, props.on && { color: colors.accent }]}>
        {props.on ? "✓ " : ""}
        {props.label}
      </Text>
    </Pressable>
  );
}

export const s = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 16,
    gap: 8,
  },
  title: { fontSize: 16, fontWeight: "600", color: colors.text },
  muted: { fontSize: 13, color: colors.muted },
  body: { fontSize: 15, color: colors.text },
  cat: { fontSize: 11, fontWeight: "700", letterSpacing: 0.6, textTransform: "uppercase", color: colors.accent },
  badge: { alignSelf: "flex-start", borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2 },
  badgeText: { fontSize: 12, fontWeight: "600" },
  button: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    paddingVertical: 11,
    paddingHorizontal: 14,
    alignItems: "center",
  },
  primary: { backgroundColor: colors.accent, borderColor: colors.accent },
  danger: { backgroundColor: colors.danger, borderColor: colors.danger },
  buttonText: { fontSize: 15, fontWeight: "600", color: colors.text },
  chip: {
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 12,
    paddingVertical: 6,
    backgroundColor: colors.surface,
  },
  chipOn: { borderColor: colors.accent, backgroundColor: colors.accentSoft },
  chipText: { fontSize: 14, color: colors.text },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  between: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 },
  input: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    backgroundColor: colors.surface,
    color: colors.text,
  },
  notice: { backgroundColor: colors.warnSoft, borderRadius: 10, padding: 10 },
  noticeText: { color: colors.warn, fontSize: 13 },
  divider: { height: 1, backgroundColor: colors.border, marginVertical: 4 },
});
