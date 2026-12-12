import type { ClinicianPrincipal, StaffAccount, staffRoles } from "@glanis/api-contract";
import type { ClinicianId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { conflict, forbidden, notFound } from "../errors";
import { appendAudit, listAudit } from "../repos/audit";
import { nowIso, orgRead, orgTransaction } from "./context";

export const staff = (p: ClinicianPrincipal) =>
  orgRead(
    p.organizationId,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<StaffAccount>`SELECT id,display_name AS "displayName",role,active FROM clinicians WHERE organization_id=${p.organizationId} ORDER BY display_name`;
    }),
  );

const actor = (p: ClinicianPrincipal) => ({ kind: "clinician" as const, id: p.clinicianId });

export const updateStaff = (
  p: ClinicianPrincipal,
  id: ClinicianId,
  input: { role: (typeof staffRoles)[number]; active: boolean; previousRole: string; previousActive: boolean },
) =>
  orgTransaction(
    p.organizationId,
    Effect.gen(function* () {
      if (p.clinicianId === id) return yield* forbidden("Another administrator must change your access.");
      const sql = yield* SqlClient.SqlClient;
      // Recheck after taking the organization lock. A previous writer may have suspended this actor.
      const [admin] = yield* sql`SELECT 1 FROM clinicians WHERE organization_id=${p.organizationId}
        AND id=${p.clinicianId} AND active AND role='admin'`;
      if (!admin) return yield* forbidden("Administrator access is no longer active.");
      const [before] =
        yield* sql<StaffAccount>`SELECT id,display_name AS "displayName",role,active FROM clinicians WHERE organization_id=${p.organizationId} AND id=${id} FOR UPDATE`;
      if (!before) return yield* notFound("Staff account");
      if (before.role !== input.previousRole || before.active !== input.previousActive)
        return yield* conflict("Staff account changed. Refresh before editing.");
      const at = yield* nowIso;
      yield* sql`UPDATE clinicians SET role=${input.role},active=${input.active} WHERE organization_id=${p.organizationId} AND id=${id}`;
      yield* sql`UPDATE clinician_sessions SET revoked_at=${at}::timestamptz WHERE organization_id=${p.organizationId} AND clinician_id=${id} AND revoked_at IS NULL`;
      yield* appendAudit(p.organizationId, {
        actor: actor(p),
        subject: null,
        type: "staff-updated",
        at,
        details: { id, ...input },
      });
      return { ...before, role: input.role, active: input.active };
    }),
  );

export const exportAudit = (p: ClinicianPrincipal) =>
  orgTransaction(
    p.organizationId,
    Effect.gen(function* () {
      yield* appendAudit(p.organizationId, {
        actor: actor(p),
        subject: null,
        type: "audit-exported",
        at: yield* nowIso,
        details: {},
      });
      // Free-form event details and patient identifiers can reveal clinical information.
      return (yield* listAudit(p.organizationId)).map(({ seq, at, type, actor }) => ({
        seq,
        at,
        type,
        actor: actor.kind === "patient" ? { ...actor, id: "redacted" } : actor,
      }));
    }),
  );
