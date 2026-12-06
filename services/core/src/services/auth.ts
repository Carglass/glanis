import type { Unauthorized } from "@glanis/api-contract";
import { Crypto } from "@glanis/domain";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { unauthorized } from "../errors";
import { clinicianByTokenHash } from "../repos/organizations";
import { linkByDeviceTokenHash } from "../repos/patients";
import { hashSecret } from "../tokens";
import type { ClinicianPrincipal, DevicePrincipal } from "./context";

export const authenticateClinician = (
  token: string | undefined,
): Effect.Effect<ClinicianPrincipal, Unauthorized | SqlError, SqlClient.SqlClient | Crypto> =>
  Effect.gen(function* () {
    if (!token) return yield* unauthorized();
    const crypto = yield* Crypto;
    const c = yield* clinicianByTokenHash(hashSecret(crypto, token));
    if (!c) return yield* unauthorized("Unknown or inactive clinician token");
    return {
      kind: "clinician",
      clinicianId: c.id,
      organizationId: c.organizationId,
      displayName: c.displayName,
      role: c.role,
    };
  });

export const authenticateDevice = (
  token: string | undefined,
): Effect.Effect<
  { readonly principal: DevicePrincipal; readonly tokenHash: string },
  Unauthorized | SqlError,
  SqlClient.SqlClient | Crypto
> =>
  Effect.gen(function* () {
    if (!token) return yield* unauthorized();
    const crypto = yield* Crypto;
    const tokenHash = hashSecret(crypto, token);
    const link = yield* linkByDeviceTokenHash(tokenHash);
    if (!link) return yield* unauthorized("Unknown device token");
    return {
      tokenHash,
      principal: {
        kind: "device",
        organizationId: link.organizationId,
        subject: link.subject,
        patientKey: link.patientKey,
      },
    };
  });
