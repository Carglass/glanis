import { CATEGORY_IDS, LABEL_DISPLAY_NAMES } from "@glanis/domain";
import { Text, View } from "react-native";
import { Badge, Card, categoryName, formatDate, Muted, s } from "../ui";
import { useWallet } from "../WalletContext";

export function RecordsScreen() {
  const { wallet } = useWallet();
  const records = wallet.records();
  const orgName = Object.fromEntries(wallet.connections().map((c) => [c.organizationId, c.organizationName]));
  if (records.length === 0) {
    return (
      <Card>
        <Text style={s.title}>No records yet</Text>
        <Muted>Link your app to a clinic in Settings. Records your clinicians sign off will appear here.</Muted>
      </Card>
    );
  }
  return (
    <View style={{ gap: 16 }}>
      {CATEGORY_IDS.filter((c) => records.some((r) => r.version.header.body.category === c)).map((category) => (
        <View key={category} style={{ gap: 8 }}>
          <Text style={s.cat}>{categoryName(category)}</Text>
          {records
            .filter((r) => r.version.header.body.category === category)
            .map((r) => {
              const h = r.version.header.body;
              return (
                <Card key={h.versionId}>
                  <Text style={s.title}>{r.version.content.title}</Text>
                  {r.version.content.text ? <Text style={s.body}>{r.version.content.text}</Text> : null}
                  {r.version.content.stopReason ? <Text style={s.body}>{r.version.content.stopReason}</Text> : null}
                  <Muted>
                    {orgName[h.organizationId] ?? h.organizationId} · {formatDate(h.signedOffAt)}
                  </Muted>
                  {h.labels.length > 0 && (
                    <View style={s.chips}>
                      {h.labels.map((l) => (
                        <Badge key={l} tone="warn">
                          {LABEL_DISPLAY_NAMES[l]}
                        </Badge>
                      ))}
                    </View>
                  )}
                </Card>
              );
            })}
        </View>
      ))}
    </View>
  );
}
