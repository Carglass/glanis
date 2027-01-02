import {
  CATEGORY_IDS,
  codeSystemName,
  describeAllergy,
  describeDosage,
  describeObservation,
  formatMeasurement,
  interpretationOf,
  isExternalAuthor,
  LABEL_DISPLAY_NAMES,
  medicationStatus,
  type RecordContent,
  type UnitSystem,
} from "@glanis/domain";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { categoryName } from "../categoryName";
import { Badge, Card, colors, formatDate, Muted, s } from "../ui";
import { useUnits } from "../units";
import { useWallet } from "../WalletContext";

export function RecordsScreen() {
  const { wallet, revision } = useWallet();
  const { units } = useUnits();
  const { records, versions, orgName, grouped } = useMemo(() => {
    void revision;
    const all = wallet.records();
    const names = Object.fromEntries(wallet.connections().map((c) => [c.organizationId, c.organizationName]));
    const groups = CATEGORY_IDS.map((category) => ({
      category,
      items: all.filter((r) => r.version.header.body.category === category),
    })).filter((g) => g.items.length > 0);
    return {
      records: all,
      versions: new Map(
        all.map(
          ({
            version: {
              header: { body },
            },
          }) => [body.recordId, body.versionId],
        ),
      ),
      orgName: names,
      grouped: groups,
    };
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
                {r.version.content.interprets && (
                  <Text style={s.body}>A note from your clinician about this result:</Text>
                )}
                <RecordFacts category={h.category} content={r.version.content} units={units} />
                {r.version.content.text ? <Text style={s.body}>{r.version.content.text}</Text> : null}
                {r.version.content.stopReason ? <Text style={s.body}>{r.version.content.stopReason}</Text> : null}
                {isExternalAuthor(h.author) && (
                  <Text style={s.body}>
                    {REPORT_STATUS[h.author.status]}Reported by {h.author.organization}. Your clinic did not write it.
                  </Text>
                )}
                {replaced(r.version.content.interprets, versions) && (
                  <Text style={s.body}>
                    Your clinic signed this for an earlier version of the report, which has changed since.
                  </Text>
                )}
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

/** The patient may not have the report at all yet, so only another version of it counts. */
const replaced = (interprets: RecordContent["interprets"], current: ReadonlyMap<string, string>) =>
  interprets !== undefined && (current.get(interprets.recordId) ?? interprets.versionId) !== interprets.versionId;

const REPORT_STATUS = {
  partial: "Partial result: more will follow. ",
  final: "",
  corrected: "Corrected by the laboratory: this replaces what it reported before. ",
  cancelled: "Cancelled by the laboratory: do not rely on this result. ",
} as const;

const MEDICATION_SOURCES = {
  prescribed: "Prescribed",
  "patient-reported": "Reported by you",
  external: "Outside prescriber",
} as const;

/** The structured facts of a record: its code, dosage, reaction, results with flags, measurements in your units. */
function RecordFacts({ category, content: c, units }: { category: string; content: RecordContent; units: UnitSystem }) {
  const lines: string[] = [];
  if (category === "medications") {
    const dosage = describeDosage(c);
    if (dosage) lines.push(dosage);
    const status = medicationStatus(c);
    if (status === "not-taking") lines.push("Not taking as prescribed");
    if (status === "stopped")
      lines.push(c.medication?.stoppedAt ? `Stopped ${formatDate(c.medication.stoppedAt)}` : "Stopped");
    if (c.medication) {
      const m = c.medication;
      lines.push(
        [MEDICATION_SOURCES[m.source], m.prescriber, m.startedAt && `since ${formatDate(m.startedAt)}`]
          .filter(Boolean)
          .join(" · "),
      );
    }
  }
  if (category === "allergies") {
    const allergy = describeAllergy(c);
    if (allergy) lines.push(allergy);
  }
  if (category === "conditions" && (c.onsetAt || c.resolvedAt))
    lines.push(
      [c.onsetAt && `Since ${formatDate(c.onsetAt)}`, c.resolvedAt && `resolved ${formatDate(c.resolvedAt)}`]
        .filter(Boolean)
        .join(" · "),
    );
  if (category === "procedures" && c.performer) lines.push(`By ${c.performer}`);
  if (c.imaging)
    lines.push([c.imaging.modality.display ?? c.imaging.modality.code, c.imaging.bodySite].filter(Boolean).join(" · "));
  if (c.components?.length)
    lines.push(
      c.components
        .map((x) => `${x.code.display ?? x.code.code} ${formatMeasurement(x.value, x.unit, units)}`)
        .join(", "),
    );
  return (
    <View style={{ gap: 2 }}>
      {c.code ? (
        <Muted>
          {codeSystemName(c.code.system)} {c.code.code}
        </Muted>
      ) : null}
      {lines.map((line) => (
        <Text key={line} style={s.body}>
          {line}
        </Text>
      ))}
      {c.observations?.map((o, i) => {
        const flag = interpretationOf(o);
        const flagged = flag !== undefined && flag !== "normal";
        return (
          // oxlint-disable-next-line react/no-array-index-key -- observations are immutable signed content
          <Text key={i} style={[s.body, flagged ? { color: colors.danger, fontWeight: "600" } : null]}>
            {describeObservation(o)}
          </Text>
        );
      })}
    </View>
  );
}
