import { GlanisApi } from "@glanis/api-contract";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as consent from "../services/consent";
import { ingestDelivery, receiveStatus } from "../services/delivery";
import { pullFeed } from "../services/feed";
import { asDevice } from "./handler";

export const deviceHandlers = HttpApiBuilder.group(GlanisApi, "device", (h) =>
  h.handleAll({
    feed: ({ query }) =>
      asDevice((d) =>
        Effect.gen(function* () {
          const ifNoneMatch = (yield* HttpServerRequest.HttpServerRequest).headers["if-none-match"];
          const res = yield* pullFeed(d, query.after ?? 0, ifNoneMatch);
          if (res.notModified) {
            return HttpServerResponse.empty({
              status: 304,
              headers: { etag: res.etag, "cache-control": "no-store" },
            });
          }
          yield* HttpEffect.appendPreResponseHandler((_req, response) =>
            Effect.succeed(HttpServerResponse.setHeader(response, "etag", res.etag)),
          );
          return { entries: res.entries, checkpoint: res.checkpoint };
        }),
      ),
    putManifest: ({ payload }) => asDevice((d) => consent.putManifest(d, payload.manifest)),
    submitGrant: ({ payload }) => asDevice((d) => consent.applyGrant(d, payload.grant)),
    submitRevocation: ({ payload }) => asDevice((d) => consent.revokeGrant(d, payload.revocation)),
    submitDecline: ({ payload }) => asDevice((d) => consent.declineRequest(d, payload.decline)),
    receiveStatus: ({ payload }) => asDevice((d) => receiveStatus(d, payload)),
    deliver: ({ payload }) => asDevice((d) => ingestDelivery(d, payload.grantId, payload.proofs, payload.bundles)),
  }),
);
