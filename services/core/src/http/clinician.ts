import { Forbidden, GlanisApi, type StaffRole } from "@glanis/api-contract";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { getHostedOrganization } from "../repos/organizations";
import * as clinical from "../services/clinical";
import * as consent from "../services/consent";
import type { ClinicianPrincipal } from "../services/context";
import * as linking from "../services/linking";
import * as practice from "../services/practice";
import * as patients from "../services/registry";
import { CurrentClinicianSession } from "../services/sessions";
import { sessionView } from "./auth-handlers";
import { asClinician, type HandlerError } from "./handler";

export const allowRoles =
  (...roles: StaffRole[]) =>
  <A, E extends HandlerError, R>(f: (p: ClinicianPrincipal) => Effect.Effect<A, E, R>) =>
    asClinician((p): Effect.Effect<A, E | Forbidden, R> =>
      roles.some((role) => role === p.role)
        ? f(p)
        : Effect.fail(new Forbidden({ code: "forbidden", message: "This action is unavailable for your role" })),
    );
const admin = allowRoles("admin");
const registry = allowRoles("physician", "receptionist");
const careTeam = allowRoles("physician", "nurse");
const physician = allowRoles("physician");

export const practiceHandlers = HttpApiBuilder.group(GlanisApi, "practice", (h) =>
  h.handleAll({
    staff: () => admin((p) => practice.staff(p)),
    careTeam: () => careTeam((p) => practice.careTeam(p)),
    updateStaff: ({ params, payload }) => admin((p) => practice.updateStaff(p, params.id, payload)),
    exportAudit: () => admin((p) => practice.exportAudit(p)),
  }),
);

export const clinicianHandlers = HttpApiBuilder.group(GlanisApi, "clinician", (h) =>
  h.handleAll({
    session: () =>
      asClinician((p) =>
        Effect.gen(function* () {
          const info = yield* CurrentClinicianSession;
          return yield* sessionView(p, info);
        }),
      ),
    me: () =>
      asClinician((p) =>
        Effect.map(getHostedOrganization(p.organizationId), (org) => ({
          id: p.clinicianId,
          displayName: p.displayName,
          role: p.role,
          organization: { id: org.id, name: org.name, publicKey: org.publicKey },
        })),
      ),
    listPatients: () => allowRoles("physician", "nurse", "receptionist")(patients.listPatients),
    registerPatient: ({ payload }) => registry((p) => patients.registerPatient(p, payload)),
    editPatient: ({ params, payload }) => registry((p) => patients.editPatient(p, params.subject, payload)),
    issueLinkCode: ({ params }) => registry((p) => linking.issueLinkCode(p, params.subject)),
    issueRelinkCode: ({ params }) => physician((p) => linking.issueRelinkCode(p, params.subject)),
    revokeDevice: ({ params, payload }) =>
      physician((p) => linking.revokeDeviceForPatient(p, params.subject, payload.linkGeneration)),
    createDraft: ({ params, payload }) => careTeam((p) => clinical.createDraft(p, params.subject, payload)),
    updateDraft: ({ params, payload }) => careTeam((p) => clinical.editDraft(p, params.draftId, payload)),
    signOffDraft: ({ params, payload }) =>
      physician((p) => clinical.signOff(p, params.draftId, payload.expectedRevision)),
    chart: ({ params }) => careTeam((p) => clinical.chart(p, params.subject)),
    createAccessRequest: ({ params, payload }) =>
      physician((p) => consent.createAccessRequest(p, params.subject, payload)),
    openReceived: ({ params }) => careTeam((p) => clinical.openReceived(p, params.versionId)),
  }),
);
