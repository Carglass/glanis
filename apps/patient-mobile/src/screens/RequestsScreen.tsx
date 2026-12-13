import {
  CATEGORY_IDS,
  type CategoryId,
  type ClinicianLabel,
  LABEL_DISPLAY_NAMES,
  PURPOSE_DISPLAY_NAMES,
} from "@glanis/domain";
import type { ApprovalChoices } from "@glanis/patient-core";
import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import { categoryName } from "../categoryName";
import { Badge, Button, Card, Chip, formatDateTime, Muted, s } from "../ui";
import { useWallet } from "../WalletContext";

export function RequestsScreen() {
  const { wallet, revision } = useWallet();
  const [open, setOpen] = useState<string | null>(null);
  const { pending, decided, orgName } = useMemo(() => {
    void revision;
    return {
      pending: wallet.pendingRequests(),
      decided: Object.values(wallet.snapshot.requests).filter((r) => r.state !== "pending"),
      orgName: Object.fromEntries(wallet.connections().map((c) => [c.organizationId, c.organizationName])),
    };
  }, [wallet, revision]);

  if (open) return <Approval requestId={open} onDone={() => setOpen(null)} />;

  return (
    <View style={{ gap: 12 }}>
      {pending.length === 0 && (
        <Card>
          <Text style={s.title}>No pending requests</Text>
          <Muted>When a clinic asks to see your records, you decide here.</Muted>
        </Card>
      )}
      {pending.map(({ request }) => {
        const r = request.body;
        return (
          <Card key={r.id}>
            <Text style={s.title}>{orgName[r.organizationId] ?? r.organizationId}</Text>
            <Muted>
              {r.requester.displayName} · {PURPOSE_DISPLAY_NAMES[r.purpose.code]}
            </Muted>
            <Text style={s.body}>“{r.purpose.text}”</Text>
            <Text style={s.body}>
              Asks for:{" "}
              {r.categories.length ? r.categories.map(categoryName).join(", ") : "anything relevant (you choose)"}
            </Text>
            <Muted>
              For {r.requestedDurationDays} days · {formatDateTime(r.createdAt)}
            </Muted>
            <Button kind="primary" label="Review" onPress={() => setOpen(r.id)} />
          </Card>
        );
      })}
      {decided.length > 0 && <Text style={[s.cat, { marginTop: 8 }]}>Decided</Text>}
      {decided.map(({ request, state }) => (
        <Card key={request.body.id}>
          <View style={s.between}>
            <Text style={s.title}>{orgName[request.body.organizationId]}</Text>
            <Badge tone={state === "approved" ? "ok" : "off"}>{state}</Badge>
          </View>
          <Muted>{request.body.purpose.text}</Muted>
        </Card>
      ))}
    </View>
  );
}

function toggle<T>(list: T[], item: T): T[] {
  return list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
}

/** The approval screen: audience, categories, sensitive opt-in, duration, warnings, retention. */
export function Approval({ requestId, onDone }: { requestId: string; onDone: () => void }) {
  const { wallet, run } = useWallet();
  const stored = wallet.snapshot.requests[requestId];
  const [choices, setChoices] = useState<ApprovalChoices>(() => wallet.defaultChoices(requestId));
  if (!stored) return null;
  const r = stored.request.body;
  const orgName =
    wallet.connections().find((c) => c.organizationId === r.organizationId)?.organizationName ?? r.organizationId;
  const held = new Set(
    wallet
      .heldSummaries()
      .filter((h) => h.organizationId !== r.organizationId)
      .map((h) => h.category),
  );
  const offered: readonly CategoryId[] = r.categories.length ? r.categories : CATEGORY_IDS.filter((c) => held.has(c));
  const warnings = wallet.approvalWarnings(r.organizationId, choices);
  const audience = choices.requesterOnly ? `only ${r.requester.displayName}` : `the care team at ${orgName}`;

  return (
    <View style={{ gap: 12 }}>
      <Card>
        <Text style={s.title}>Share with {orgName}?</Text>
        <Muted>
          {r.requester.displayName} ({r.requester.role}) · {PURPOSE_DISPLAY_NAMES[r.purpose.code]}
        </Muted>
        <Text style={s.body}>“{r.purpose.text}”</Text>
      </Card>

      <Card>
        <Text style={s.title}>What to share</Text>
        <View style={s.chips}>
          {offered.map((c) => (
            <Chip
              key={c}
              label={`${categoryName(c)}${held.has(c) ? "" : " (none held)"}`}
              on={choices.categories.includes(c)}
              onPress={() => setChoices({ ...choices, categories: toggle(choices.categories, c) })}
            />
          ))}
        </View>
        {r.sensitivityScopes.length > 0 && (
          <>
            <Muted>Also asked for sensitive records about:</Muted>
            <View style={s.chips}>
              {r.sensitivityScopes.map((l: ClinicianLabel) => (
                <Chip
                  key={l}
                  label={LABEL_DISPLAY_NAMES[l]}
                  on={choices.includeSensitive.includes(l)}
                  onPress={() => setChoices({ ...choices, includeSensitive: toggle(choices.includeSensitive, l) })}
                />
              ))}
            </View>
          </>
        )}
      </Card>

      <Card>
        <Text style={s.title}>Who and how long</Text>
        <View style={s.chips}>
          <Chip
            label="Care team"
            on={!choices.requesterOnly}
            onPress={() => setChoices({ ...choices, requesterOnly: false })}
          />
          <Chip
            label={`Only ${r.requester.displayName}`}
            on={Boolean(choices.requesterOnly)}
            onPress={() => setChoices({ ...choices, requesterOnly: true })}
          />
        </View>
        <View style={s.chips}>
          {[...new Set([7, 30, 90, r.requestedDurationDays])]
            .filter((d) => d <= r.requestedDurationDays)
            .sort((x, y) => x - y)
            .map((d) => (
              <Chip
                key={d}
                label={`${d} days`}
                on={choices.durationDays === d}
                onPress={() => setChoices({ ...choices, durationDays: d })}
              />
            ))}
        </View>
        <Muted>
          Readable by {audience} for {choices.durationDays} days. Records added later in these categories are shared
          too.
        </Muted>
      </Card>

      {warnings.length > 0 && (
        <View style={s.notice}>
          {warnings.map((w) => (
            <Text key={`${w.kind}-${w.category}`} style={s.noticeText}>
              {w.kind === "records-withheld"
                ? `⚠ ${w.count} sensitive or restricted ${categoryName(w.category).toLowerCase()} record${w.count > 1 ? "s" : ""} will not be shared. The clinic may have an incomplete picture.`
                : `⚠ You are sharing ${categoryName(w.because).toLowerCase()} but not ${categoryName(w.category).toLowerCase()}. Some medicines are unsafe in pregnancy.`}
            </Text>
          ))}
        </View>
      )}

      <Card style={{ backgroundColor: "#f8faf9" }}>
        <Muted>
          You can revoke this at any time. Records the clinic never opened are then deleted. Records it did open are
          sealed: hidden from clinical use, but kept for the clinic's legal retention period.
        </Muted>
      </Card>

      <Button
        kind="primary"
        label="Share"
        disabled={choices.categories.length === 0}
        onPress={() => void run((w) => w.approve(requestId, choices)).then(onDone)}
      />
      <Button kind="secondary" label="Decline" onPress={() => void run((w) => w.decline(requestId)).then(onDone)} />
      <Button kind="secondary" label="Back" onPress={onDone} />
    </View>
  );
}
