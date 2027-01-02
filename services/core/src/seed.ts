import { ClinicianId, Crypto, OrganizationId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { OrgSigner } from "./crypto/org-signer";
import { createClinician, createHostedOrganization, listOrganizations } from "./repos/organizations";
import { nowIso } from "./services/context";
import { hashSecret } from "./tokens";

/**
 * Development data: two organizations on one node, enough to run the
 * Foundation demonstration. Tokens are fixed so the apps can
 * offer a sign-in list; never run this against a production database.
 *
 * Signing keys are created inside `OrgSigner`; PostgreSQL stores only public keys.
 */
const DEV_ORGANIZATIONS = [
  {
    id: "org-harbor",
    name: "Harbor Family Clinic",
    clinicians: [
      { id: "clin-okafor", displayName: "Dr. Amara Okafor", role: "physician", token: "dev-okafor" },
      { id: "clin-lindgren", displayName: "Dr. Mateo Lindgren", role: "physician", token: "dev-lindgren" },
      // Without an admin nobody at Harbor could set up appointment types or bookable hours.
      { id: "clin-harbor-admin", displayName: "Jordan Reyes", role: "admin", token: "dev-harbor-admin" },
      { id: "clin-harbor-desk", displayName: "Priya Nair", role: "receptionist", token: "dev-harbor-desk" },
      { id: "clin-harbor-nurse", displayName: "Tomas Silva", role: "nurse", token: "dev-harbor-nurse" },
    ],
  },
  {
    id: "org-northside",
    name: "Northside Hospital",
    clinicians: [
      { id: "clin-brandt", displayName: "Dr. Lucas Brandt", role: "physician", token: "dev-brandt" },
      { id: "clin-desk", displayName: "Sam Patel", role: "receptionist", token: "dev-desk" },
      { id: "clin-admin", displayName: "Alex Chen", role: "admin", token: "dev-admin" },
      { id: "clin-moreau", displayName: "Ines Moreau", role: "nurse", token: "dev-moreau" },
    ],
  },
] as const;

export const seedDevelopmentData = Effect.gen(function* () {
  if ((yield* listOrganizations).length > 0) return;
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Crypto;
  const signer = yield* OrgSigner;
  const at = yield* nowIso;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const org of DEV_ORGANIZATIONS) {
        const orgId = OrganizationId.make(org.id);
        const key = yield* signer.createKey(orgId, at);
        yield* createHostedOrganization({ id: orgId, name: org.name, key });
        for (const c of org.clinicians) {
          yield* createClinician({
            id: ClinicianId.make(c.id),
            organizationId: orgId,
            displayName: c.displayName,
            role: c.role,
            tokenHash: hashSecret(crypto, c.token),
            devToken: c.token,
          });
        }
      }
    }),
  );
});
