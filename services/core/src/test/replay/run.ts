/**
 * Replays one day at the fictional Harbor Family Clinic and the next morning, twice, and compares what
 * could be observed. Usage: `pnpm clinic:replay [--seed <n>]`.
 *
 * Each part of a run is its own process. Only the files in the run's directory reach the next one: the
 * node's database and signing keys, the patients' wallets and the journal.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { PHASES } from "./harbor-day";
import { blockNetwork, Practice, readJournal } from "./practice";

type Phase = keyof typeof PHASES;
const PHASE_NAMES = Object.keys(PHASES) as Phase[];

const { values } = parseArgs({
  options: {
    seed: { type: "string", default: "1" },
    // Set only on the processes this script starts.
    phase: { type: "string" },
    dir: { type: "string" },
  },
});
const seed = Number(values.seed);
if (!Number.isSafeInteger(seed) || seed < 0) throw new Error("--seed must be a whole number");

/** Plays one phase in this process. */
async function play(phase: Phase, dir: string): Promise<void> {
  await blockNetwork();
  const practice = new Practice(dir, PHASES[phase].start);
  try {
    await PHASES[phase].run(practice, seed);
  } finally {
    await practice.close();
  }
}

/** The journal as lines to read: who did what, when and how it ended. */
const timeline = (dir: string): string =>
  readJournal(dir)
    .map((e) => ("observed" in e ? `${e.at}  (observed)` : `${e.at}  ${e.actor} ${e.action}: ${e.result}`))
    .join("\n");

function fail(root: string, dir: string, message: string): never {
  console.error(`\n${timeline(dir)}\n`);
  console.error(`FAILED: ${message}`);
  console.error(`  scenario   harbor-day, seed ${seed}, clock starts at ${PHASES.day.start.toISOString()}`);
  console.error(`  reproduce  pnpm clinic:replay --seed ${seed}`);
  console.error(`  state      ${root} (databases, wallets and journal.jsonl of each run)`);
  process.exit(1);
}

/** Runs every phase twice, each in a fresh process, and compares the two journals. */
function main(): void {
  const root = mkdtempSync(join(tmpdir(), "glanis-clinic-replay-"));
  const runs = ["run-1", "run-2"].map((name) => join(root, name)) as [string, string];
  for (const dir of runs) {
    mkdirSync(dir);
    for (const phase of PHASE_NAMES) {
      const started = performance.now();
      const { status, signal } = spawnSync(
        process.execPath,
        [
          "--import",
          "vite-plus/register",
          fileURLToPath(import.meta.url),
          "--phase",
          phase,
          "--dir",
          dir,
          "--seed",
          String(seed),
        ],
        { stdio: "inherit" },
      );
      if (status !== 0) fail(root, dir, `${phase} ended with ${signal ?? `exit code ${status}`}`);
      console.log(`${dir}: ${phase} replayed in ${((performance.now() - started) / 1000).toFixed(1)} s`);
    }
  }
  const [first, second] = [readJournal(runs[0]), readJournal(runs[1])];
  for (let i = 0; i < Math.max(first.length, second.length); i++) {
    try {
      assert.deepStrictEqual(second[i], first[i]);
    } catch (e) {
      fail(root, runs[1], `the runs differ at journal line ${i + 1}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  console.log(`\n${timeline(runs[0])}\n\nBoth runs gave the same outcomes (seed ${seed}).`);
  rmSync(root, { recursive: true, force: true });
}

const phase = PHASE_NAMES.find((name) => name === values.phase);
if (phase && values.dir) await play(phase, values.dir);
else main();
