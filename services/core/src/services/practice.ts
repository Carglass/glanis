import type { ClinicianPrincipal, StaffRole } from "@glanis/api-contract";
import type { ClinicianId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { conflict, forbidden, notFound } from "../errors";
import { appendAudit, listAudit } from "../repos/audit";
import { staffRows } from "../repos/encounters";
import { actorOf, nowIso, orgRead, orgTransaction } from "./context";
import { CLINICAL } from "./encounters/context";
import { requireCurrentActor } from "./staff-authority";

export const staff = (p: ClinicianPrincipal) =>
  orgRead(
    p.organizationId,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return staffRows(
        yield* sql`SELECT id,display_name AS "displayName",role,active FROM clinicians WHERE organization_id=${p.organizationId} ORDER BY display_name`,
      );
    }),
  );

export const careTeam = (p: ClinicianPrincipal) =>
  Effect.map(staff(p), (all) => ({
    staff: all
      .filter((s) => s.active && CLINICAL.some((role) => role === s.role))
      .map(({ id, displayName, role }) => ({ clinicianId: id, displayName, role })),
  }));

export const updateStaff = (
  p: ClinicianPrincipal,
  id: ClinicianId,
  input: { role: StaffRole; active: boolean; previousRole: string; previousActive: boolean },
) =>
  orgTransaction(
    p.organizationId,
    Effect.gen(function* () {
      if (p.clinicianId === id) return yield* forbidden("Another administrator must change your access.");
      if (p.role !== "admin") return yield* forbidden("Administrator access required.");
      yield* requireCurrentActor(p);
      const sql = yield* SqlClient.SqlClient;
      const [before] = staffRows(
        yield* sql`SELECT id,display_name AS "displayName",role,active FROM clinicians WHERE organization_id=${p.organizationId} AND id=${id} FOR UPDATE`,
      );
      if (!before) return yield* notFound("Staff account");
      if (before.role !== input.previousRole || before.active !== input.previousActive)
        return yield* conflict("Staff account changed. Refresh before editing.");
      const at = yield* nowIso;
      yield* sql`UPDATE clinicians SET role=${input.role},active=${input.active} WHERE organization_id=${p.organizationId} AND id=${id}`;
      yield* sql`UPDATE clinician_sessions SET revoked_at=${at}::timestamptz WHERE organization_id=${p.organizationId} AND clinician_id=${id} AND revoked_at IS NULL`;
      yield* appendAudit(p.organizationId, {
        actor: actorOf(p),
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
      yield* requireCurrentActor(p);
      yield* appendAudit(p.organizationId, {
        actor: actorOf(p),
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
