import { AuditActor, AuditEventType, ClinicianId, IsoDateTime } from "@glanis/domain";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";
import { DomainErrors } from "./errors";

export { STAFF_ROLES as staffRoles } from "./encounters";

import { STAFF_ROLES as staffRoles } from "./encounters";

const Role = Schema.Literals(staffRoles);
const StaffAccount = Schema.Struct({
  id: ClinicianId,
  displayName: Schema.String,
  role: Schema.String,
  active: Schema.Boolean,
});
export type StaffAccount = typeof StaffAccount.Type;
const AuditMetadata = Schema.Struct({ seq: Schema.Int, at: IsoDateTime, actor: AuditActor, type: AuditEventType });
export class PracticeApi extends HttpApiGroup.make("practice")
  .add(HttpApiEndpoint.get("staff", "/practice/staff", { success: Schema.Array(StaffAccount), error: DomainErrors }))
  .add(
    HttpApiEndpoint.put("updateStaff", "/practice/staff/:id", {
      params: { id: ClinicianId },
      payload: Schema.Struct({
        role: Role,
        active: Schema.Boolean,
        previousRole: Schema.String,
        previousActive: Schema.Boolean,
      }),
      success: StaffAccount,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("exportAudit", "/practice/audit-export", {
      success: Schema.Array(AuditMetadata),
      error: DomainErrors,
    }),
  ) {}
