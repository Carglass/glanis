import { LABEL_DISPLAY_NAMES } from "@glanis/domain";
import type { GrantStatus } from "@glanis/patient-core";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { categoryName } from "../categoryName";
import { Badge, Button, Card, formatDateTime, Muted, s } from "../ui";
import { useWallet } from "../WalletContext";

const STATUS: Record<GrantStatus, { label: string; tone: "ok" | "warn" | "off" | "danger" }> = {
  pending: { label: "Waiting for the clinic", tone: "warn" },
  active: { label: "Sharing", tone: "ok" },
  "revocation-pending": { label: "Stopped here — clinic not yet confirmed", tone: "warn" },
  revoked: { label: "Revoked", tone: "off" },
  replaced: { label: "Replaced", tone: "off" },
  expired: { label: "Expired", tone: "off" },
};

export function SharingScreen() {
  const { wallet, revision, run } = useWallet();
  const { grants, orgName } = useMemo(() => {
    void revision;
    return {
      grants: Object.values(wallet.snapshot.grants).sort((a, b) =>
        b.grant.body.issuedAt.localeCompare(a.grant.body.issuedAt),
      ),
      orgName: Object.fromEntries(wallet.connections().map((c) => [c.organizationId, c.organizationName])),
    };
  }, [wallet, revision]);
  if (grants.length === 0) {
    return (
      <Card>
        <Text style={s.title}>You are not sharing anything</Text>
        <Muted>Grants you approve appear here. You can stop any of them at any time.</Muted>
      </Card>
    );
  }
  return (
    <View style={{ gap: 12 }}>
      {grants.map((g) => {
        const body = g.grant.body;
        const org = body.grantee.organizationId;
        const holdings = wallet.snapshot.holdings[org] ?? {};
        const sealed = g.delivered.filter((v) => holdings[v] === "sealed").length;
        const deleted = g.delivered.filter((v) => holdings[v] === "deleted").length;
        const grantStatus = wallet.grantStatus(g);
        const status = STATUS[grantStatus];
        return (
          <Card key={body.id}>
            <View style={s.between}>
              <Text style={s.title}>{orgName[org] ?? org}</Text>
              <Badge tone={status.tone}>{status.label}</Badge>
            </View>
            <Text style={s.body}>{body.categories.map(categoryName).join(", ")}</Text>
            {body.includeSensitive.length > 0 && (
              <Muted>Including: {body.includeSensitive.map((l) => LABEL_DISPLAY_NAMES[l]).join(", ")}</Muted>
            )}
            <Muted>
              {body.grantee.clinicianId ? "One named clinician" : "Care team"} · until {formatDateTime(body.expiresAt)}
            </Muted>
            <Muted>
              {g.delivered.length} record{g.delivered.length === 1 ? "" : "s"} delivered
              {sealed ? ` · ${sealed} sealed` : ""}
              {deleted ? ` · ${deleted} deleted` : ""}
            </Muted>
            {(grantStatus === "active" || grantStatus === "pending") && (
              <Button kind="danger" label="Stop sharing" onPress={() => void run((w) => w.revoke(body.id))} />
            )}
          </Card>
        );
      })}
    </View>
  );
}
