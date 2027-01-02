import type { AuditEvent } from "@glanis/domain";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { describeRefusal } from "../refusalText";
import { Card, formatDateTime, Muted, s } from "../ui";
import { useWallet } from "../WalletContext";

const DESCRIBE: Partial<Record<AuditEvent["type"], string>> = {
  "patient-linked": "You linked your app",
  "link-code-issued": "A clinician issued a link code for you",
  "chart-viewed": "A clinician viewed your record at this clinic",
  "record-signed-off": "A clinician signed off a record",
  "record-accessed": "A clinician opened a record you shared",
  "access-denied": "A clinician was refused access to a record",
  "manifest-updated": "Your discovery settings were updated",
  "request-created": "A clinician asked for access",
  "request-declined": "You declined a request",
  "grant-applied": "Your grant took effect",
  "grant-revoked": "Your revocation took effect",
  "grant-expired": "A grant expired",
  "grant-replaced": "A grant was replaced",
  "record-status-received": "A clinic received a correction to a shared record",
  "records-delivered": "Records were delivered from your device",
  "record-sealed": "A record was sealed (kept only for legal retention)",
  "record-deleted": "A record was deleted",
  "record-unsealed": "A sealed record became visible again",
  "relink-code-issued": "A clinician issued a re-link code for you",
  "patient-key-rotated": "A new device took over your link (your previous device can no longer act for you)",
  "device-revoked": "A device's access was revoked",
  "patient-updated": "The clinic updated your registration details",
  "encounter-opened": "A visit was opened",
  "encounter-roomed": "Rooming for a visit was completed",
  "encounter-documentation-reset": "An unsigned visit note was cleared",
  "encounter-signed": "A visit note was signed",
  "encounter-cancelled": "A visit was cancelled",
  "encounter-addendum-added": "An addendum was added to a visit note",
  "record-corrected": "A record was corrected",
  "record-retracted": "A record was withdrawn",
  "report-filed": "Your clinic received an outside report about you. No clinician there had reviewed it yet",
  "result-acknowledged": "A clinician reviewed an outside report about you",
  "lab-order-placed": "A clinician ordered a laboratory test for you",
  "lab-order-cancelled": "A laboratory test order was cancelled",
  "lab-order-sent": "Your clinic contacted a laboratory about a test order",
  "lab-requisition-issued": "A clinician prepared a printed laboratory order for you",
  "result-released": "A result your clinic held for review was released to you",
};

const describe = (e: AuditEvent): string =>
  e.type === "delivery-rejected" ? describeRefusal(e.details) : (DESCRIBE[e.type] ?? e.type);

export function ActivityScreen() {
  const { wallet, revision } = useWallet();
  const { events, orgName, checkpoints } = useMemo(() => {
    void revision;
    const conns = wallet.connections();
    return {
      events: wallet.activity(),
      orgName: Object.fromEntries(conns.map((c) => [c.organizationId, c.organizationName])),
      checkpoints: conns.map((c) => ({
        name: c.organizationName,
        cp: wallet.checkpoints(c.organizationId).at(-1),
      })),
    };
  }, [wallet, revision]);
  return (
    <View style={{ gap: 12 }}>
      <Card>
        <Text style={s.title}>Who did what with your data</Text>
        <Muted>Every access is logged by the clinic and shown here.</Muted>
        {checkpoints.map(
          ({ name, cp }) =>
            cp && (
              <Muted key={name}>
                {name}: signed audit checkpoint #{cp.body.seq} kept on this device
              </Muted>
            ),
        )}
      </Card>
      {events.map((e) => (
        <Card key={`${e.organizationId}-${e.seq}`}>
          <Text style={s.body}>{describe(e)}</Text>
          <Muted>
            {orgName[e.organizationId] ?? e.organizationId} · {e.actor.kind} · {formatDateTime(e.at)}
          </Muted>
        </Card>
      ))}
    </View>
  );
}
