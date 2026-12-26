import { type CryptoShape, type OrganizationId, type SigningKeyPair, Subject, sign } from "@glanis/domain";
import type { WalletChange } from "./rows";
import type { VaultKeyInfo } from "./services";
import type { Connection } from "./state";

/** The `connections` row of a wallet linked to `orgId`, whose link statement `orgKey` signed. */
export function connectionRow(
  crypto: CryptoShape,
  orgId: OrganizationId,
  orgKey: SigningKeyPair,
  patientKey: VaultKeyInfo,
  overrides: Partial<Connection> = {},
): WalletChange {
  const subject = Subject.make("subj-1");
  const value: Connection = {
    organizationId: orgId,
    organizationName: "Harbor Clinic",
    organizationKey: orgKey.publicKey,
    nodeUrl: "https://harbor.test",
    nodeId: "node-harbor",
    subject,
    keyId: patientKey.keyId,
    publicKey: patientKey.publicKey,
    linkGeneration: 1,
    linkStatement: sign(
      crypto,
      {
        type: "link-statement",
        organizationId: orgId,
        subject,
        patientKey: patientKey.publicKey,
        issuedAt: "2026-12-06T09:00:00.000Z",
      },
      orgKey.seed,
    ),
    deviceToken: "tok-1",
    status: "active",
    lastSyncedAt: null,
    discovery: { include: [], exclude: [] },
    manifest: { categories: [], issuedAt: "2026-12-06T09:00:00.000Z", acknowledged: true },
    ...overrides,
  };
  return { table: "connections", key: orgId, value };
}
