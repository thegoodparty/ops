import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "vitest";
import { isCacheable } from "../cache";
import { checkoutFor, loadRecord, readManifest, scoreCaseRun, selectCases } from "../expect";
import { replayCase, type Result } from "../replay";
import { readReplayRun } from "../suite";

const run = readReplayRun();
const manifestPath = run.manifest;
if (!manifestPath) throw new Error("The expected suite requires a manifest");
// Eval only, do not merge: replay just the cases Bedrock got wrong before.
const cases = selectCases(readManifest(manifestPath), { case: run.case ?? "ops-plan-consistent-change,omni-prompt-text-test,omni-3370-contact-upload-body-cap,omni-3891-drop-column-rollout,omni-2594-free-texts-stamp-before-cas,omni-2747-sms-cutoff-null-kickoff,omni-2977-mrp-per-tract-on-request,omni-3023-mrp-read-on-home-load,secret-exposure", split: run.split });
if (cases.length === 0) {
  throw new Error(
    `no expected case matches${run.case ? ` --case ${run.case}` : ""}${run.split ? ` --split ${run.split}` : ""}`,
  );
}

const records = new Map(cases.map((c) => [c.id, loadRecord(c, manifestPath)]));
// A bundle case is simulated unless its source says it is a real PR, whose head
// commit GitHub still serves.
const synthetic = new Set(
  cases.filter((c) => c.source === "simulated").map((c) => records.get(c.id)!.bundle.headSha),
);
const checkout = checkoutFor(synthetic, run.mirrorDir);

// A run slot is reusable when its result file is readable and cacheable; an
// unreadable one, or a review that errored, replays. `--force` replays regardless.
const reusable = (path: string): boolean => {
  if (run.force) return false;
  try {
    return isCacheable(JSON.parse(readFileSync(path, "utf-8")) as Result);
  } catch (err) {
    if (err instanceof SyntaxError || (err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
};

const slots = cases.flatMap((c) =>
  Array.from({ length: run.replays }, (_, i) => ({ c, n: i + 1 })),
);
const pending = slots.filter(({ c, n }) => !reusable(join(run.out, c.id, `run-${n}.json`)));
console.error(`Replaying ${pending.length} run(s); ${slots.length - pending.length} already had results`);

describe("expected", () => {
  if (pending.length === 0) {
    test("every run already had a result", () => {});
    return;
  }
  for (const { c, n } of pending) {
    test.concurrent(`${c.id} run ${n}`, async () => {
      if (run.planOnly) {
        console.error(`  would replay ${c.id} run ${n}`);
        return;
      }
      const result = await replayCase(
        records.get(c.id)!,
        { workDir: join(run.workDir, `run-${n}`), variant: run.variant },
        undefined,
        checkout,
      );
      const path = join(run.out, c.id, `run-${n}.json`);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(result, null, 2));
      // This run slot's checkout is finished with, so the next replay in it starts
      // clean and a long suite does not fill the disk.
      rmSync(join(run.workDir, `run-${n}`, c.id), { recursive: true, force: true });
      // The same line the loops printed. A block reads "reason not judged" here:
      // replay does not call the block judge, scoring does.
      console.error(`  ${c.id} run ${n}: ${scoreCaseRun(c, result).outcome}`);
    });
  }
});
