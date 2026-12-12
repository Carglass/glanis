import { GlanisApi, NotFound } from "@glanis/api-contract";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { devClinicians, listOrganizations } from "../repos/organizations";
import { NodeIdentity } from "../services/context";
import * as linking from "../services/linking";
import { toHandler } from "./handler";
import type { AppOptions } from "./options";

export const publicHandlers = (options: AppOptions) =>
  HttpApiBuilder.group(GlanisApi, "public", (h) =>
    h.handleAll({
      health: () => Effect.succeed({ ok: true as const }),
      directory: () =>
        toHandler(
          Effect.gen(function* () {
            const { nodeId } = yield* NodeIdentity;
            const orgs = yield* listOrganizations;
            return {
              nodeId,
              organizations: orgs.map(({ id, name, publicKey }) => ({ id, name, publicKey })),
            };
          }),
        ),
      devClinicians: () =>
        options.dev
          ? toHandler(Effect.map(devClinicians, (clinicians) => ({ clinicians })))
          : Effect.fail(new NotFound({ code: "not_found", message: "No such route" })),
      link: ({ payload }) => toHandler(linking.linkDevice(payload)),
      organizationKeys: ({ params }) => toHandler(linking.organizationKeys(params.organizationId)),
      redeemRelink: ({ payload }) => toHandler(linking.redeemRelinkCode(payload.code)),
      relink: ({ payload }) => toHandler(linking.relinkDevice(payload)),
      revokeDevice: ({ payload }) => toHandler(linking.revokeDeviceBySignature(payload.revocation)),
    }),
  );
