import { canReadVerified } from "@glanis/domain";
import * as Effect from "effect/Effect";
import type { StoredGrant } from "../repos/consent";
import { careTeam } from "../repos/organizations";
import type { ReceivedHeader } from "../repos/received";
import type { ClinicianPrincipal } from "./context";
import { nodeVerifiedEvaluationContext, toVerifiedHeldHeader } from "./evaluation-context";

/** The records shared from other organizations that this clinician may read now. */
export const readableReceived = (
  c: ClinicianPrincipal,
  subject: string,
  at: string,
  loaded: { readonly held: readonly ReceivedHeader[]; readonly grants: StoredGrant[]; readonly linked: boolean },
) =>
  Effect.gen(function* () {
    const received = loaded.held.filter((r) => r.state === "active");
    if (received.length === 0) return received;
    const team = yield* careTeam(c.organizationId);
    const evaluation = yield* nodeVerifiedEvaluationContext(c.organizationId, subject, at, loaded.held, [], {
      linkVerified: loaded.linked,
      grants: loaded.grants,
    });
    const reader = { organizationId: c.organizationId, clinicianId: c.clinicianId };
    const active = loaded.grants.filter((g) => g.status === "active");
    return received.filter((r) => {
      const verified = toVerifiedHeldHeader(r.headerBody);
      return active.some((g) => canReadVerified(reader, team, g.grant, verified, evaluation.ctx));
    });
  });
