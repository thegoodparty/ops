import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "vitest";
import type { ReviewRecord } from "../../schema";
import { loadCases, loadScenarios, scenarioNames } from "../cases";
import { SplitSchema } from "../expect";
import { replayCase } from "../replay";
import { readReplayRun } from "../suite";

const run = readReplayRun();
const casesDir = run.casesDir;
if (casesDir === undefined) {
  throw new Error("no cases directory; `review:eval replay --cases <dir>` is what provides it");
}

let records = loadCases(casesDir);
if (run.split !== undefined) {
  // The scenarios manifest is the only mapping from a case record to its split,
  // the same one `--split` read before.
  if (run.manifest === undefined) {
    throw new Error(`--split needs --manifest, the scenarios.json that labels each case`);
  }
  const inSplit = scenarioNames(loadScenarios(run.manifest, { split: SplitSchema.parse(run.split) }));
  records = records.filter((r) => inSplit.has(r.runId));
}
if (run.case !== undefined) {
  const ids = new Set(run.case.split(","));
  records = records.filter((r) => ids.has(r.runId));
}
if (records.length === 0) {
  throw new Error(
    `no pairwise case in ${casesDir}${run.case ? ` matching --case ${run.case}` : ""}${run.split ? ` in split ${run.split}` : ""}`,
  );
}

// A slot with a readable result file is skipped, whatever that result says; a
// comparison does not care whether the earlier side passed. `--force` replays.
const slots = records.flatMap((record) =>
  Array.from({ length: run.replays }, (_, i) => ({ record, n: i + 1 })),
);
const pending = slots.filter(({ record, n }) => {
  if (run.force) return true;
  try {
    JSON.parse(readFileSync(join(run.out, record.runId, `run-${n}.json`), "utf-8"));
    return false;
  } catch (err) {
    if (err instanceof SyntaxError || (err as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw err;
  }
});
console.error(`Replaying ${pending.length} run(s); ${slots.length - pending.length} already had results`);

describe("pairwise", () => {
  if (pending.length === 0) {
    test("every run already had a result", () => {});
    return;
  }
  for (const { record, n } of pending) {
    test.concurrent(`${record.runId} run ${n}`, async () => {
      if (run.planOnly) {
        console.error(`  would replay ${record.runId} run ${n}`);
        return;
      }
      const result = await replayCase(record, {
        workDir: join(run.workDir, `run-${n}`),
        variant: run.variant,
      });
      const path = join(run.out, record.runId, `run-${n}.json`);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(result, null, 2));
      rmSync(join(run.workDir, `run-${n}`, record.runId), { recursive: true, force: true });
    });
  }
});
