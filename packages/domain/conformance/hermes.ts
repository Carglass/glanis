/**
 * Runs the golden vectors on Hermes with `@noble/*`, the code path the
 * patient app ships (ADR-0008 §4). CI bundles this file with esbuild and runs
 * it twice: from source, and as `hermesc -O` bytecode.
 *
 * Prints `CONFORMANCE OK <passed>/<total>` on success, the line CI looks for;
 * anything else, or an uncaught error, fails the job.
 */
import "./hermes-random";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { Grant } from "../src/consent";
import { Crypto, Signed } from "../src/crypto";
import { CryptoNobleLive } from "../src/crypto-noble";
import { runConformance } from "./runner";
import { vectors } from "./vectors";

const log = (globalThis as { print?: (line: string) => void }).print ?? (() => {});

// The service as the app resolves it: through the Effect layer, not the constructor.
const crypto = Effect.runSync(
  Effect.provide(
    Effect.gen(function* () {
      return yield* Crypto;
    }),
    CryptoNobleLive,
  ),
);
// And Effect Schema decoding on this VM, with a signed object from the vectors.
const decoded = Schema.decodeUnknownExit(Signed(Grant), { onExcessProperty: "error" })(
  vectors.evaluation.objects.grant,
);
if (Exit.isFailure(decoded)) throw new Error(`CONFORMANCE FAILED: Schema decode on Hermes: ${String(decoded.cause)}`);

const report = runConformance(crypto);
const total = report.results.length;
for (const f of report.failed) log(`FAIL ${f.set} / ${f.name}${f.detail ? `: ${f.detail}` : ""}`);
if (report.failed.length > 0 || total === 0) {
  throw new Error(`CONFORMANCE FAILED ${report.failed.length}/${total} on ${report.backend}`);
}
log(`CONFORMANCE OK ${report.passed}/${total} (${report.backend}, layer and schema checked)`);
