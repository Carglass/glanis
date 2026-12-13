import { CATEGORY_IDS, LABEL_DISPLAY_NAMES } from "@glanis/domain";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { categoryName } from "../categoryName";
import { Badge, Card, formatDate, Muted, s } from "../ui";
import { useWallet } from "../WalletContext";

export function RecordsScreen() {
  const { wallet, revision } = useWallet();
  const { records, orgName, grouped } = useMemo(() => {
    void revision;
    const all = wallet.records();
    const names = Object.fromEntries(wallet.connections().map((c) => [c.organizationId, c.organizationName]));
    const byCat = new Map<string, typeof all>();
    for (const r of all) {
      const cat = r.version.header.body.category;
      const list = byCat.get(cat);
      if (list) list.push(r);
      else byCat.set(cat, [r]);
    }
    const groups = CATEGORY_IDS.flatMap((c) => {
      const items = byCat.get(c);
      return items ? [{ category: c, items }] : [];
    });
    return { records: all, orgName: names, grouped: groups };
  }, [wallet, revision]);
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
      {grouped.map(({ category, items }) => (
        <View key={category} style={{ gap: 8 }}>
          <Text style={s.cat}>{categoryName(category)}</Text>
          {items.map((r) => {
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
