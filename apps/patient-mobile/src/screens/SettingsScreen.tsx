import type { RelinkTicket } from "@glanis/api-contract";
import { recoveryBackupRequired } from "@glanis/patient-core";
import { useRef, useState } from "react";
import { Text, TextInput, View } from "react-native";
import { pickBackupFile, shareExportedBackup } from "../backupFileIo";
import { categoryName } from "../categoryName";
import { errorText } from "../errorText";
import { Badge, Button, Card, Chip, colors, formatDateTime, Muted, s } from "../ui";
import { useUnits } from "../units";
import { useWallet } from "../WalletContext";
import type { ExportedBackupFile, PendingRecovery } from "../walletCustody";
import { IntakeCardSection } from "./IntakeCardSection";

const DEFAULT_NODE = process.env.EXPO_PUBLIC_GLANIS_NODE_URL ?? "http://localhost:4000";

function connectionBadge(status: "active" | "relink-required" | "device-revoked", keyRevoked: boolean) {
  if (status === "active" && keyRevoked) return { label: "Re-link required", tone: "warn" as const };
  if (status === "active") return { label: "Active", tone: "ok" as const };
  if (status === "relink-required") return { label: "Re-link required", tone: "warn" as const };
  return { label: "Device revoked", tone: "danger" as const };
}

export function SettingsScreen() {
  const {
    wallet,
    recoveryEnvelopeNeedsRepair,
    syncing,
    prepareRecovery,
    confirmRecovery,
    repairRecoveryEnvelope,
    exportBackup,
    restoreFromBackup,
    pendingRestoreFile: restoreFile,
    setPendingRestoreFile: setRestoreFile,
    run,
  } = useWallet();
  const { units, setUnits } = useUnits();
  const [nodeUrl, setNodeUrl] = useState(DEFAULT_NODE);
  const [code, setCode] = useState("");

  // Pending recovery code held in memory until the patient confirms saving it (never committed early).
  const [pendingRotation, setPendingRotation] = useState<PendingRecovery | null>(null);
  const [freshBackup, setFreshBackup] = useState<ExportedBackupFile | null>(null);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);

  // Restore-from-backup state (`restoreFile` lives in WalletProvider so Android picker auto-lock keeps it).
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [restoreCode, setRestoreCode] = useState("");

  // Re-link after device loss / restore: bind displayed ticket to the exact inputs verified.
  const [relinkNodeUrl, setRelinkNodeUrl] = useState(DEFAULT_NODE);
  const [relinkCode, setRelinkCode] = useState("");
  const [verifiedRelink, setVerifiedRelink] = useState<{
    readonly ticket: RelinkTicket;
    readonly nodeUrl: string;
    readonly code: string;
  } | null>(null);
  const relinkVerifySeqRef = useRef(0);

  const shareFile = async (exported: ExportedBackupFile) => {
    setShareError(null);
    try {
      await shareExportedBackup(exported);
    } catch (e) {
      setShareError(errorText(e));
    }
  };

  return (
    <View style={{ gap: 12 }}>
      <Card>
        <Text style={s.title}>Units</Text>
        <Muted>
          How measurements such as temperature, height and weight are shown. Your records keep their exact values.
        </Muted>
        <View style={s.chips}>
          <Chip label="Metric (°C, cm, kg)" on={units === "metric"} onPress={() => setUnits("metric")} />
          <Chip label="US (°F, in, lb)" on={units === "us-customary"} onPress={() => setUnits("us-customary")} />
        </View>
      </Card>
      <IntakeCardSection />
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
          disabled={syncing || code.trim().length < 4}
          onPress={() =>
            void run(async (w) => {
              await w.link(nodeUrl.trim(), code);
              setCode("");
            })
          }
        />
      </Card>

      <Card>
        <View style={s.between}>
          <Text style={s.title}>Recovery code</Text>
          <Badge tone={recoveryEnvelopeNeedsRepair ? "warn" : "ok"}>
            {recoveryEnvelopeNeedsRepair ? "Needs repair" : "Configured"}
          </Badge>
        </View>
        {recoveryBackupRequired(wallet.meta) && (
          <View style={s.notice}>
            <Text style={s.noticeText}>
              No backup is protected by your current recovery code yet. Export a fresh encrypted backup below.
              {wallet.meta.lastBackupAt !== null ? " Older backups still open only with your previous code." : ""}
            </Text>
          </View>
        )}
        {recoveryEnvelopeNeedsRepair && (
          <View style={s.notice}>
            <Text style={s.noticeText}>
              Local recovery envelope could not be repaired on unlock. Free up storage and retry repair, or rotate your
              recovery code below so biometric changes do not lock you out.
            </Text>
            <View style={{ marginTop: 8 }}>
              <Button
                kind="primary"
                label={syncing ? "Repairing…" : "Retry envelope repair"}
                disabled={syncing}
                onPress={() => void repairRecoveryEnvelope()}
              />
            </View>
          </View>
        )}
        <Muted>
          Your 256-bit recovery code encrypts wallet backups and unlocks your local key if device biometrics change.
          Glanis never stores this code.
        </Muted>
        {wallet.meta.recoveryCodeChangedAt && (
          <Muted>
            Last changed {formatDateTime(wallet.meta.recoveryCodeChangedAt)}. Older backups still open only with the
            older recovery code.
          </Muted>
        )}
        {pendingRotation && (
          <View style={s.notice}>
            <Text style={[s.noticeText, { fontWeight: "700", marginBottom: 4 }]}>
              Write this new recovery code down now — it will not be shown again:
            </Text>
            <Text selectable style={[s.body, { fontFamily: "monospace", letterSpacing: 0.5 }]}>
              {pendingRotation.recoveryCode}
            </Text>
            <Muted>
              Confirming activates this code, updates your local device envelope, and creates a fresh encrypted backup.
              Older backups still open only with your previous recovery code.
            </Muted>
            <View style={{ marginTop: 8, gap: 8 }}>
              <Button
                kind="primary"
                label={syncing ? "Activating & backing up…" : "I saved it — activate & make fresh backup"}
                disabled={syncing}
                onPress={() =>
                  void confirmRecovery(pendingRotation).then(async (ok) => {
                    if (!ok) {
                      pendingRotation.discard();
                      setPendingRotation(null);
                      return;
                    }
                    setPendingRotation(null);
                    setShareError(null);
                    setBackupNotice(null);
                    const exported = await exportBackup();
                    if (exported) {
                      setFreshBackup(exported);
                      setBackupNotice(
                        `Recovery code rotated and fresh encrypted backup prepared for sharing (${exported.fileName}). Older backups still open only with the old code.`,
                      );
                    } else {
                      setShareError(
                        "Your new recovery code is active, but exporting a fresh backup failed. Export a new encrypted backup below before relying on it (older backups still open only with your previous code).",
                      );
                    }
                  })
                }
              />
              <Button
                label="Cancel"
                disabled={syncing}
                onPress={() => {
                  pendingRotation.discard();
                  setPendingRotation(null);
                }}
              />
            </View>
          </View>
        )}
        {freshBackup && (
          <Button
            kind="primary"
            label={`Share fresh backup (${freshBackup.fileName})`}
            onPress={() => void shareFile(freshBackup)}
          />
        )}
        {!pendingRotation && (
          <Button
            label="Rotate recovery code & make fresh backup"
            disabled={syncing}
            onPress={() =>
              void prepareRecovery().then((p) => {
                if (p) {
                  setFreshBackup(null);
                  setPendingRotation(p);
                }
              })
            }
          />
        )}
      </Card>

      <Card>
        <Text style={s.title}>Encrypted backup & restore</Text>
        <Muted>
          Backups are end-to-end encrypted (ML-KEM-1024 + AES-256-GCM) and excluded from iCloud and Android Auto Backup.
        </Muted>
        {wallet.meta.lastBackupAt && (
          <Muted>
            Last backup created {formatDateTime(wallet.meta.lastBackupAt)}. Glanis cannot confirm an external save. Keep
            a copy outside this device.
          </Muted>
        )}
        {wallet.meta.restoredAt && <Muted>Last restored {formatDateTime(wallet.meta.restoredAt)}</Muted>}
        {backupNotice && (
          <View style={s.notice}>
            <Text style={s.noticeText}>{backupNotice}</Text>
          </View>
        )}
        {shareError && (
          <View style={[s.notice, { backgroundColor: colors.dangerSoft }]}>
            <Text style={[s.noticeText, { color: colors.danger }]}>{shareError}</Text>
          </View>
        )}
        <Button
          kind="primary"
          label="Export encrypted backup"
          disabled={syncing}
          onPress={() =>
            void exportBackup().then(async (exported) => {
              if (!exported) return;
              setBackupNotice(`Encrypted backup prepared for sharing (${exported.fileName}).`);
              await shareFile(exported);
            })
          }
        />
        <Button
          label={restoreOpen || restoreFile ? "Hide restore" : "Restore from backup file"}
          onPress={() => {
            if (restoreOpen || restoreFile) {
              setRestoreOpen(false);
              setRestoreFile(null);
            } else {
              setRestoreOpen(true);
            }
          }}
        />
        {(restoreOpen || restoreFile) && (
          <View style={{ gap: 8, marginTop: 4 }}>
            <Muted>
              Restoring decrypts into a staging area and replaces the wallet only after every chunk authenticates.
              Restored clinics require a re-link code before signing again.
            </Muted>
            <Button
              label={restoreFile ? `Selected: ${restoreFile.name}` : "Choose .glnsbk backup file"}
              onPress={() => {
                setShareError(null);
                void pickBackupFile().then(
                  (f) => {
                    if (f) setRestoreFile(f);
                  },
                  (e: unknown) => setShareError(errorText(e)),
                );
              }}
            />
            <TextInput
              style={s.input}
              secureTextEntry
              value={restoreCode}
              onChangeText={setRestoreCode}
              placeholder="Recovery code (XXXX-XXXX-…)"
              autoCapitalize="characters"
              autoCorrect={false}
              accessibilityLabel="Restore recovery code"
            />
            <Button
              kind="danger"
              label="Verify & restore backup"
              disabled={syncing || !restoreFile || restoreCode.trim().length < 20}
              onPress={() => {
                if (!restoreFile) return;
                void restoreFromBackup(restoreFile.openSource(), restoreCode).then((ok) => {
                  if (ok) {
                    setRestoreOpen(false);
                    setRestoreCode("");
                    setBackupNotice("Wallet restored. Re-link each clinic below with a clinician re-link code.");
                  }
                });
              }}
            />
          </View>
        )}
      </Card>

      <Card>
        <Text style={s.title}>Re-link with a code</Text>
        <Muted>
          After restoring a backup or losing a device, enter the re-link code your clinic issued after proofing your
          identity. This moves authority to a fresh key and cuts off the old device. A clinic that changed its security
          key also gives you a re-link code.
        </Muted>
        <TextInput
          style={s.input}
          value={relinkCode}
          onChangeText={(v) => {
            relinkVerifySeqRef.current++;
            setRelinkCode(v);
            setVerifiedRelink(null);
          }}
          placeholder="Re-link code"
          autoCapitalize="characters"
          autoCorrect={false}
          accessibilityLabel="Re-link code"
        />
        <TextInput
          style={s.input}
          value={relinkNodeUrl}
          onChangeText={(v) => {
            relinkVerifySeqRef.current++;
            setRelinkNodeUrl(v);
            setVerifiedRelink(null);
          }}
          placeholder="Clinic server address"
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel="Re-link clinic server address"
        />
        {verifiedRelink ? (
          <View style={s.notice}>
            <Text style={s.noticeText}>
              Ready to re-link {verifiedRelink.ticket.organization.name} ({verifiedRelink.nodeUrl}, generation{" "}
              {verifiedRelink.ticket.linkGeneration} → {verifiedRelink.ticket.linkGeneration + 1}). Confirm to rotate
              your patient key and cut off the previous device.
            </Text>
            <View style={{ marginTop: 8, gap: 8 }}>
              <Button
                kind="primary"
                label={`Confirm re-link to ${verifiedRelink.ticket.organization.name}`}
                disabled={syncing}
                onPress={() => {
                  const target = verifiedRelink;
                  void run(async (w) => {
                    await w.relink(target.nodeUrl, target.code);
                    relinkVerifySeqRef.current++;
                    setRelinkCode("");
                    setVerifiedRelink(null);
                  });
                }}
              />
              <Button label="Cancel" onPress={() => setVerifiedRelink(null)} />
            </View>
          </View>
        ) : (
          <Button
            label="Verify re-link code"
            disabled={syncing || relinkCode.trim().length < 4}
            onPress={() => {
              const reqSeq = ++relinkVerifySeqRef.current;
              const targetUrl = relinkNodeUrl.trim();
              const targetCode = relinkCode;
              void run(async (w) => {
                const ticket = await w.redeemRelinkCode(targetUrl, targetCode);
                if (reqSeq === relinkVerifySeqRef.current) {
                  setVerifiedRelink({ ticket, nodeUrl: targetUrl, code: targetCode });
                }
              });
            }}
          />
        )}
      </Card>

      {wallet.connections().map((c) => {
        const preview = wallet.discoveryPreview(c.organizationId);
        const keyRevoked = wallet.clinicKeyRevoked(c.organizationId);
        const badge = connectionBadge(c.status, keyRevoked);
        const synced = wallet.lastSyncedAt(c.organizationId);
        return (
          <Card key={c.organizationId}>
            <View style={s.between}>
              <Text style={s.title}>{c.organizationName}</Text>
              <Badge tone={badge.tone}>{badge.label}</Badge>
            </View>
            <Muted>
              Link generation {c.linkGeneration} · Last synced {synced ? formatDateTime(synced) : "never"}
            </Muted>
            {c.status !== "active" && (
              <View style={s.notice}>
                <Text style={s.noticeText}>
                  {c.status === "relink-required"
                    ? "Restored from backup. Use a re-link code above to activate a fresh key, or remote-kill the lost device below."
                    : "This device's access was revoked. Ask the clinic for a re-link code to reconnect."}
                </Text>
              </View>
            )}
            {c.status === "active" && keyRevoked && (
              <View style={s.notice}>
                <Text style={s.noticeText}>
                  This clinic changed its security key. New records cannot be checked until you re-link. Ask the clinic
                  for a re-link code and enter it above. The records already on this phone stay.
                </Text>
              </View>
            )}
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
            <View style={s.divider} />
            <Button
              kind="danger"
              label="Remote kill lost device"
              disabled={syncing}
              onPress={() =>
                void run(async (w) => {
                  const res = await w.revokeLostDevice(c.organizationId, c.linkGeneration);
                  setBackupNotice(`Device access at ${c.organizationName} revoked (${formatDateTime(res.revokedAt)}).`);
                })
              }
            />
          </Card>
        );
      })}
    </View>
  );
}
