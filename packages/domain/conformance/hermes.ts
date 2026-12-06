/**
 * Runs the golden vectors on Hermes with `@noble/*`, the code path the
 * patient app ships (ADR-0008 §4). CI bundles this file with esbuild and runs
 * it twice: from source, and as `hermesc -O` bytecode.
 *
 * Prints `CONFORMANCE OK <passed>/<total>` on success, the line CI looks for;
 * anything else, or an uncaught error, fails the job.
 */
import "./hermes-random";
import { makeCryptoNoble } from "../src/crypto-noble";
import { runConformance } from "./runner";

const log = (globalThis as { print?: (line: string) => void }).print ?? (() => {});

const report = runConformance(makeCryptoNoble());
const total = report.results.length;
for (const f of report.failed) log(`FAIL ${f.set} / ${f.name}${f.detail ? `: ${f.detail}` : ""}`);
if (report.failed.length > 0 || total === 0) {
  throw new Error(`CONFORMANCE FAILED ${report.failed.length}/${total} on ${report.backend}`);
}
log(`CONFORMANCE OK ${report.passed}/${total} (${report.backend})`);
