import { ClinicianId, type CryptoShape, OrganizationId } from "@glanis/domain";
import type { Database } from "./db/database";
import { createClinician, createHostedOrganization, listOrganizations } from "./repos/organizations";
import { hashSecret } from "./tokens";

/**
 * Development data: two organizations on one node, enough to run the
 * Foundation demonstration (ADR-0003 §9). Tokens are fixed so the apps can
 * offer a sign-in list; never run this against a production database.
 */
export const DEV_ORGANIZATIONS = [
  {
    id: "org-harbor",
    name: "Harbor Family Clinic",
    clinicians: [{ id: "clin-okafor", displayName: "Dr. Amara Okafor", role: "physician", token: "dev-okafor" }],
  },
  {
    id: "org-northside",
    name: "Northside Hospital",
    clinicians: [
      { id: "clin-brandt", displayName: "Dr. Lucas Brandt", role: "physician", token: "dev-brandt" },
      { id: "clin-moreau", displayName: "Ines Moreau", role: "nurse", token: "dev-moreau" },
    ],
  },
] as const;

export async function seedDevelopmentData(db: Database, crypto: CryptoShape): Promise<boolean> {
  if ((await listOrganizations(db)).length > 0) return false;
  await db.transaction(async (tx) => {
    for (const org of DEV_ORGANIZATIONS) {
      await createHostedOrganization(tx, {
        id: OrganizationId.make(org.id),
        name: org.name,
        keys: crypto.generateSigningKeyPair(),
      });
      for (const c of org.clinicians) {
        await createClinician(tx, {
          id: ClinicianId.make(c.id),
          organizationId: OrganizationId.make(org.id),
          displayName: c.displayName,
          role: c.role,
          tokenHash: hashSecret(c.token),
          devToken: c.token,
        });
      }
    }
  });
  return true;
}
