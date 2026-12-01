import { useState } from "react";
import { Text, TextInput, View } from "react-native";
import { Button, Card, Chip, categoryName, formatDateTime, Muted, s } from "../ui";
import { useWallet } from "../WalletContext";

const DEFAULT_NODE = process.env.EXPO_PUBLIC_GLANIS_NODE_URL ?? "http://localhost:4000";

export function SettingsScreen() {
  const { wallet, run } = useWallet();
  const [nodeUrl, setNodeUrl] = useState(DEFAULT_NODE);
  const [code, setCode] = useState("");
  return (
    <View style={{ gap: 12 }}>
      <Card>
        <Text style={s.title}>Link a clinic</Text>
        <Muted>Enter the one-time code your clinic gave you. A new key is created just for that clinic.</Muted>
        <TextInput
          style={s.input}
          value={code}
          onChangeText={setCode}
          placeholder="Link code"
          autoCapitalize="characters"
          autoCorrect={false}
          accessibilityLabel="Link code"
        />
        <TextInput
          style={s.input}
          value={nodeUrl}
          onChangeText={setNodeUrl}
          placeholder="Clinic server address"
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel="Clinic server address"
        />
        <Button
          kind="primary"
          label="Link"
          disabled={code.trim().length < 4}
          onPress={() =>
            void run(async (w) => {
              await w.link(nodeUrl.trim(), code);
              setCode("");
            })
          }
        />
      </Card>

      {wallet.connections().map((c) => {
        const preview = wallet.discoveryPreview(c.organizationId);
        return (
          <Card key={c.organizationId}>
            <Text style={s.title}>{c.organizationName}</Text>
            <Muted>Last synced {c.lastSyncedAt ? formatDateTime(c.lastSyncedAt) : "never"}</Muted>
            <Text style={[s.body, { marginTop: 6 }]}>What this clinic can see exists elsewhere</Text>
            <Muted>
              Only the category names, never content, counts or dates. Sensitive records and notes are hidden unless you
              show them.
            </Muted>
            {preview.categories.length === 0 && <Muted>You hold no records from other clinics yet.</Muted>}
            <View style={s.chips}>
              {preview.categories.map(({ category, shownByDefault }) => {
                const on = preview.shared.includes(category);
                return (
                  <Chip
                    key={category}
                    label={categoryName(category)}
                    on={on}
                    onPress={() => {
                      const prefs = {
                        include: preview.preferences.include.filter((x) => x !== category),
                        exclude: preview.preferences.exclude.filter((x) => x !== category),
                      };
                      if (on && shownByDefault) prefs.exclude.push(category);
                      if (!on && !shownByDefault) prefs.include.push(category);
                      void run((w) => w.setDiscoveryPreferences(c.organizationId, prefs));
                    }}
                  />
                );
              })}
            </View>
          </Card>
        );
      })}
    </View>
  );
}
