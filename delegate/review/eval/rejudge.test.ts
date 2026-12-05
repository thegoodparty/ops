import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Finding } from "../schema";
import type { BlockJudge, BlockJudgment } from "./block-judge";
import { judgeCachePath, judgeKey } from "./expect";
import type { ExpectedCase } from "./expect";
import { MAX_FLIPPED_CASES, flippedCases, rejudge, renderRejudge } from "./rejudge";
import type { Result } from "./replay";

const finding = (path: string): Finding => ({ path, line: 1, body: `issue in ${path}`, category: "bugs", confidence: "high" });

const blocked = (findings: Finding[]): Result =>
  ({ caseId: "x", repo: "thegoodparty/omni", prNumber: 1, headSha: "s", variant: "v", output: { status: "complete", findings, summary: "s" } }) as unknown as Result;

const approved = (): Result =>
  ({ caseId: "x", repo: "thegoodparty/omni", prNumber: 1, headSha: "s", variant: "v", output: { status: "complete", findings: [], summary: "s" } }) as unknown as Result;

const blockCase = (id: string, split: "tune" | "holdout" = "tune"): ExpectedCase => ({
  id,
  bundle: `${id}.bundle.json`,
  expect: { verdict: "block", reason: `the reason for ${id}` },
  tests: "t",
  split,
  source: "simulated",
  kind: "bug",
});

const write = (dir: string, c: ExpectedCase, runs: Result[]) => {
  mkdirSync(join(dir, c.id), { recursive: true });
  runs.forEach((r, i) => writeFileSync(join(dir, c.id, `run-${i + 1}.json`), JSON.stringify(r)));
};

const fixed = (answer: BlockJudgment) => {
  let calls = 0;
  const judge: BlockJudge = async () => (calls++, answer);
  return { judge, calls: () => calls };
};

const match: BlockJudgment = { match: true, finding: 1, why: "finding 1 is it" };
const miss: BlockJudgment = { match: false, why: "about | something else" };

test("uses the cached Anthropic verdict when its key matches, judges fresh otherwise, and writes nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rejudge-"));
  const c = blockCase("a");
  const fs1 = [finding("a.ts")];
  write(dir, c, [blocked(fs1), blocked([finding("b.ts")]), approved()]);
  const runFile = join(dir, c.id, "run-1.json");
  writeFileSync(judgeCachePath(runFile), JSON.stringify({ key: judgeKey("the reason for a", fs1), ...match }));
  const before = readdirSync(join(dir, c.id)).sort();

  const anthropic = fixed(miss);
  const bedrock = fixed(match);
  const rows = await rejudge([c], dir, 3, { anthropic: anthropic.judge, bedrock: bedrock.judge });

  assert.equal(anthropic.calls(), 1, "only the uncached run is judged on Anthropic");
  assert.equal(bedrock.calls(), 2, "an approved run is not judged");
  assert.deepEqual(rows.map((r) => [r.run, r.anthropicSource, r.flipped]), [[1, "cached", false], [2, "fresh", true]]);
  assert.deepEqual(readdirSync(join(dir, c.id)).sort(), before);
  assert.equal(existsSync(judgeCachePath(join(dir, c.id, "run-2.json"))), false);
});

test("skips non-block cases and counts a case once however many of its runs flip", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rejudge-"));
  const a = blockCase("a");
  const b = blockCase("b");
  const approve: ExpectedCase = { ...blockCase("c"), expect: { verdict: "approve" } } as ExpectedCase;
  write(dir, a, [blocked([finding("a.ts")]), blocked([finding("a.ts")])]);
  write(dir, b, [blocked([finding("b.ts")])]);
  write(dir, approve, [blocked([finding("c.ts")])]);
  const bedrock = fixed(match);
  const rows = await rejudge([a, b, approve], dir, 3, { anthropic: fixed(miss).judge, bedrock: bedrock.judge });
  assert.equal(bedrock.calls(), 3);
  assert.deepEqual(flippedCases(rows), ["a", "b"]);
  assert.ok(flippedCases(rows).length > MAX_FLIPPED_CASES);
  assert.match(renderRejudge(rows), /keep the Anthropic judge for Stage B/);
});

test("the report names tune cases and shows holdout cases only as a count", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rejudge-"));
  const tune = blockCase("tune-case");
  const hold = blockCase("secret-holdout", "holdout");
  write(dir, tune, [blocked([finding("a.ts")])]);
  write(dir, hold, [blocked([finding("b.ts")])]);
  const rows = await rejudge([tune, hold], dir, 3, { anthropic: fixed(match).judge, bedrock: fixed(miss).judge });
  const report = renderRejudge(rows);
  assert.doesNotMatch(report, /secret-holdout/);
  assert.match(report, /tune-case/);
  assert.match(report, /in 2 case\(s\): tune-case and 1 holdout case\(s\)/);
  assert.match(report, /Holdout: 1 run\(s\) in 1 case\(s\), 1 case\(s\) flipped\./);
  assert.match(report, /about \\\| something else/, "a pipe in the why does not break the table");
});

test("with no flips the Bedrock judge is cleared for Stage B", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rejudge-"));
  const c = blockCase("a");
  write(dir, c, [blocked([finding("a.ts")])]);
  const rows = await rejudge([c], dir, 3, { anthropic: fixed(match).judge, bedrock: fixed(match).judge });
  assert.deepEqual(flippedCases(rows), []);
  assert.match(renderRejudge(rows), /the Bedrock judge can score Stage B/);
});
