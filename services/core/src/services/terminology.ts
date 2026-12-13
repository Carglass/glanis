import type { ClinicalSettings, ClinicalSettingsInput, Concept, Forbidden } from "@glanis/api-contract";
import type { Crypto, TerminologyDomain } from "@glanis/domain";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { appendAudit } from "../repos/audit";
import { getClinicalSettings, putClinicalSettings } from "../repos/clinical-settings";
import { TerminologyProvider } from "../terminology/search";
import { type ClinicianPrincipal, nowIso, orgRead, orgTransaction } from "./context";
import { actorOf, CLINICAL, requireRole } from "./encounters/context";
import { requireCurrentActor } from "./staff-authority";

/** The clinic's region and unit system. Every staff role reads them: they shape entry and display. */
export const clinicalSettings = (
  c: ClinicianPrincipal,
): Effect.Effect<ClinicalSettings, SqlError, SqlClient.SqlClient> =>
  orgRead(c.organizationId, getClinicalSettings(c.organizationId));

export const updateClinicalSettings = (
  c: ClinicianPrincipal,
  input: ClinicalSettingsInput,
): Effect.Effect<ClinicalSettings, Forbidden | SqlError, SqlClient.SqlClient | Crypto> =>
  Effect.gen(function* () {
    yield* requireRole(c, ["admin"]);
    return yield* orgTransaction(
      c.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(c);
        const at = yield* nowIso;
        yield* putClinicalSettings(c.organizationId, input, c.clinicianId, at);
        yield* appendAudit(c.organizationId, {
          type: "clinical-settings-updated",
          at,
          actor: actorOf(c),
          subject: null,
          details: { ...input },
        });
        return { ...input, updatedAt: at };
      }),
    );
  });

/** Concepts for coded entry, from the code systems of the clinic's region. */
export const searchTerminology = (
  c: ClinicianPrincipal,
  domain: TerminologyDomain,
  query: string,
): Effect.Effect<{ concepts: readonly Concept[] }, Forbidden | SqlError, SqlClient.SqlClient | TerminologyProvider> =>
  Effect.gen(function* () {
    yield* requireRole(c, CLINICAL);
    const settings = yield* clinicalSettings(c);
    const provider = yield* TerminologyProvider;
    return { concepts: provider.search(settings.terminologyRegion, domain, query) };
  });
