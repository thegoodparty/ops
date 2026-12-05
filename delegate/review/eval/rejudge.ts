/**
 * Re-judge stored block verdicts on Bedrock, with the reviewer's output held
 * fixed: the check before the eval's judge moves off Anthropic.
 *
 * For every block case's run in `--base` (the `<case>/run-<n>.json` layout the
 * expected suite writes), the Anthropic verdict is the cached `.judge.json` when
 * its key still matches, and a fresh Anthropic call otherwise. The Bedrock
 * judge then answers the same question. Nothing is written next to the runs,
 * so the gate's own cache is left as it was.
 *
 * A case flips when any of its runs gets a different `match`. More than
 * `MAX_FLIPPED_CASES` flipped cases exits non-zero: the judge stays on
 * Anthropic for Stage B.
 *
 * Holdout cases count toward the flips but are shown only as a number, as the
 * gate report shows them, so the table can be posted where tuning happens.
 *
 * Needs ANTHROPIC_API_KEY plus DELEGATE_BEDROCK_ROLE_ARN and
 * DELEGATE_BEDROCK_PROFILES, so it runs where the eval role can be assumed.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BlockJudgmentSchema, defaultBlockJudge, judgeProvider } from "./block-judge";
import type { BlockJudge, BlockJudgment } from "./block-judge";
import {
  DEFAULT_MANIFEST,
  blockingFindings,
  judgeCachePath,
  judgeKey,
  parseFlags,
  readManifest,
  selectCases,
} from "./expect";
import type { ExpectedCase, Split } from "./expect";
import type { Result } from "./replay";

export const MAX_FLIPPED_CASES = 1;

export interface RejudgeRow {
  caseId: string;
  split: Split;
  run: number;
  anthropic: BlockJudgment;
  anthropicSource: "cached" | "fresh";
  bedrock: BlockJudgment;
  flipped: boolean;
}

const cachedJudgment = (runFile: string, key: string): BlockJudgment | undefined => {
  try {
    const cached = JSON.parse(readFileSync(judgeCachePath(runFile), "utf-8")) as { key?: unknown };
    if (cached.key === key) return BlockJudgmentSchema.parse(cached);
  } catch {}
  return undefined;
};

export const rejudge = async (
  cases: ExpectedCase[],
  dir: string,
  runs: number,
  judges: { anthropic: BlockJudge; bedrock: BlockJudge },
  concurrency = 4,
): Promise<RejudgeRow[]> => {
  const tasks: Array<{ c: ExpectedCase; reason: string; run: number; file: string }> = [];
  for (const c of cases) {
    if (c.expect.verdict !== "block") continue;
    for (let run = 1; run <= runs; run++) {
      const file = join(dir, c.id, `run-${run}.json`);
      if (existsSync(file)) tasks.push({ c, reason: c.expect.reason, run, file });
    }
  }
  const rows: Array<RejudgeRow | undefined> = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      const { c, reason, run, file } = tasks[i];
      const findings = blockingFindings(JSON.parse(readFileSync(file, "utf-8")) as Result);
      if (!findings) continue;
      const cached = cachedJudgment(file, judgeKey(reason, findings));
      const anthropic = cached ?? (await judges.anthropic(reason, findings));
      const bedrock = await judges.bedrock(reason, findings);
      rows[i] = {
        caseId: c.id,
        split: c.split,
        run,
        anthropic,
        anthropicSource: cached ? "cached" : "fresh",
        bedrock,
        flipped: anthropic.match !== bedrock.match,
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  return rows.filter((r): r is RejudgeRow => r !== undefined);
};

export const flippedCases = (rows: RejudgeRow[]): string[] =>
  [...new Set(rows.filter((r) => r.flipped).map((r) => r.caseId))].sort();

const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\s+/g, " ");

const verdict = (j: BlockJudgment): string => (j.match ? `match${j.finding ? ` (#${j.finding})` : ""}` : "no match");

export const renderRejudge = (rows: RejudgeRow[]): string => {
  const flipped = flippedCases(rows);
  const keep = flipped.length > MAX_FLIPPED_CASES;
  const shown = rows.filter((r) => r.split !== "holdout");
  const holdout = rows.filter((r) => r.split === "holdout");
  const shownFlipped = flippedCases(shown);
  const holdoutFlipped = flippedCases(holdout).length;
  return [
    "## Block judge: Anthropic vs Bedrock at constant reviewer output",
    "",
    `${rows.length} judged run(s) across ${new Set(rows.map((r) => r.caseId)).size} block case(s). ` +
      `${rows.filter((r) => r.flipped).length} run(s) flipped, in ${flipped.length} case(s)` +
      (shownFlipped.length > 0 ? `: ${shownFlipped.join(", ")}` : "") +
      (holdoutFlipped > 0 ? `${shownFlipped.length > 0 ? " and" : ":"} ${holdoutFlipped} holdout case(s)` : "") +
      ".",
    "",
    keep
      ? `More than ${MAX_FLIPPED_CASES} case flipped: keep the Anthropic judge for Stage B.`
      : `At most ${MAX_FLIPPED_CASES} case flipped: the Bedrock judge can score Stage B.`,
    "",
    "| case | run | Anthropic | Bedrock | flipped | Bedrock's why |",
    "| --- | --- | --- | --- | --- | --- |",
    ...shown.map((r) =>
      `| ${cell(r.caseId)} | ${r.run} | ${verdict(r.anthropic)}${r.anthropicSource === "fresh" ? " (fresh)" : ""} | ${verdict(r.bedrock)} | ${r.flipped ? "yes" : ""} | ${cell(r.bedrock.why)} |`,
    ),
    "",
    `Holdout: ${holdout.length} run(s) in ${new Set(holdout.map((r) => r.caseId)).size} case(s), ${holdoutFlipped} case(s) flipped.`,
    "",
  ].join("\n");
};

const main = async (): Promise<void> => {
  const flags = parseFlags(process.argv.slice(2));
  if (!flags.base) throw new Error("--base is needed: a directory of <case>/run-<n>.json results");
  const runs = Number(flags.runs ?? 3);
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error("--runs must be a positive integer");
  if (judgeProvider(process.env) !== "bedrock") {
    throw new Error("re-judging needs DELEGATE_BEDROCK_ROLE_ARN and DELEGATE_BEDROCK_PROFILES");
  }
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("re-judging needs ANTHROPIC_API_KEY for uncached verdicts");

  const cases = selectCases(readManifest(resolve(flags.manifest ?? DEFAULT_MANIFEST)), { case: flags.case, split: flags.split });
  const rows = await rejudge(cases, resolve(flags.base), runs, {
    anthropic: defaultBlockJudge({ ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY }),
    bedrock: defaultBlockJudge(process.env),
  });
  const report = renderRejudge(rows);
  if (flags.out) writeFileSync(resolve(flags.out), report);
  console.log(report);
  if (flippedCases(rows).length > MAX_FLIPPED_CASES) process.exitCode = 1;
};

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
