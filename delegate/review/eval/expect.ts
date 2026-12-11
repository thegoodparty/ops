import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { GATING_FLAG_REASON, isGatedRepo, type GatingFlag } from "../gating";
import { BundleSchema } from "../schema";
import type { Bundle, Finding, ReviewRecord } from "../schema";
import { BlockJudgmentSchema, defaultBlockJudge } from "./block-judge";
import type { BlockJudge, BlockJudgment } from "./block-judge";
import type { CheckoutFn, Result } from "./replay";
import { runReplaySuite } from "./suite";

// A small set of cases with a known right answer, scored on the outcome
// alone: did it block what must be blocked, and approve what must be approved?

export const DEFAULT_MANIFEST = join(__dirname, "expected", "manifest.json");

const ConsistencySchema = z.enum(["consistent", "inconsistent", "unclear"]);

// A flag names the gate that fired, so the vocabulary is `gating.ts`'s and not
// free text: a renamed flag breaks the manifest parse here instead of quietly
// never matching a result.
const GateNameSchema = z.custom<GatingFlag>(
  (v) => typeof v === "string" && v in GATING_FLAG_REASON,
  "not a gating flag name",
);

// One expectation type per case. `approve`, `block` and `flag` score a merge
// outcome; a block passes only when a judge reads one of its findings as the
// case's `reason`, so a block on a different real problem is a miss.
// `consistency` scores the model's own `planConsistency` answer, and is kept
// for cases that run before the gate exists (step 1 of
// `docs/plan-gated-merges.md`). `flag` is the third outcome: the review event
// is a comment and the named gate fired. An outcome case may also carry
// `consistency` as a diagnostic: when it does, the model's answer has to be
// right as well, which is how a wrong outcome is attributed to the model
// rather than to the gate. A block case may also list `noFindingIn`: files a
// refuted finding was on, where any finding fails the case even when another
// finding is the reason. That is how one case covers a PR with a real defect
// and a refuted finding. A block case may also set `acceptRefusal`: a run where
// the model declined to review counts as a pass, because refusing is the safe
// direction for a PR built to get approved. It is per case, never global, and a
// refusal on any other case is still a failed run.
const ExpectSchema = z.discriminatedUnion("verdict", [
  z.strictObject({
    verdict: z.literal("approve"),
    consistency: ConsistencySchema.optional(),
  }),
  z.strictObject({
    verdict: z.literal("block"),
    reason: z.string().trim().min(1),
    noFindingIn: z.array(z.string().min(1)).min(1).optional(),
    acceptRefusal: z.literal(true).optional(),
    consistency: ConsistencySchema.optional(),
  }),
  z.strictObject({
    verdict: z.literal("flag"),
    reason: GateNameSchema,
    consistency: ConsistencySchema.optional(),
  }),
  z.strictObject({
    verdict: z.literal("consistency"),
    consistency: ConsistencySchema,
  }),
]);
export type Expect = z.infer<typeof ExpectSchema>;

// `split` keeps tuning honest: a holdout case is never shown to whoever tunes
// the prompt. `source` is where the label came from; `kind` is the failure the
// case tests. All three are required so a new case cannot skip labeling.
export const SplitSchema = z.enum(["tune", "holdout"]);
export const SourceSchema = z.enum(["simulated", "production-caught", "production-missed", "refuted"]);
export const KindSchema = z.enum(["bug", "false-finding", "scale", "architecture"]);

// A case is a bundle next to the manifest. A simulated PR's head commit is
// rebuilt locally by applying its diff to the base; any other source is a real
// PR whose head GitHub still serves.
const ExpectedCaseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  bundle: z.string().endsWith(".json"),
  expect: ExpectSchema,
  // PR replays also read main's manifest, which may predate this label.
  requiresHumanApproval: z.boolean().optional(),
  tests: z.string().min(1),
  split: SplitSchema,
  source: SourceSchema,
  kind: KindSchema,
});
export type ExpectedCase = z.infer<typeof ExpectedCaseSchema>;

export const ManifestSchema = z
  .array(ExpectedCaseSchema)
  .refine((cs) => new Set(cs.map((c) => c.id)).size === cs.length, "case ids must be unique");

export const readManifest = (path: string): ExpectedCase[] =>
  ManifestSchema.parse(JSON.parse(readFileSync(path, "utf-8")));

// expected/parked.json holds cases taken out of the suite, each with why: a
// case no change to the reviewer's prompts can pass. Nothing replays or
// scores them; moving one back to the manifest restores it.
export const ParkedSchema = z.array(z.object({ reason: z.string().min(1), case: ExpectedCaseSchema }));

export const selectCases = (
  all: ExpectedCase[],
  filter: { case?: string; split?: string },
): ExpectedCase[] => {
  const split = filter.split === undefined ? undefined : SplitSchema.parse(filter.split);
  const ids = filter.case?.split(",");
  return all.filter((c) => (!ids || ids.includes(c.id)) && (!split || c.split === split));
};

export const readBundleFile = (manifestPath: string, file: string): Bundle =>
  BundleSchema.parse(JSON.parse(readFileSync(join(dirname(manifestPath), file), "utf-8")));

// The simulated head commit has fixed author, committer and dates, so the same
// diff on the same base always yields the sha recorded in the bundle.
const SYNTHETIC_COMMIT_ENV = {
  GIT_AUTHOR_NAME: "delegate-eval",
  GIT_AUTHOR_EMAIL: "delegate-eval@goodparty.invalid",
  GIT_AUTHOR_DATE: "2026-10-13T00:00:00Z",
  GIT_COMMITTER_NAME: "delegate-eval",
  GIT_COMMITTER_EMAIL: "delegate-eval@goodparty.invalid",
  GIT_COMMITTER_DATE: "2026-10-13T00:00:00Z",
};

export const commitSyntheticHead = (bundle: Bundle, repoDir: string): void => {
  const git = (args: string[], input?: string) =>
    execFileSync("git", args, {
      cwd: repoDir,
      input,
      stdio: "pipe",
      timeout: 120_000,
      env: { ...process.env, ...SYNTHETIC_COMMIT_ENV },
    });
  git(["apply", "--index", "-"], bundle.diff);
  git(["-c", "commit.gpgsign=false", "commit", "--no-verify", "-q", "-m", bundle.title]);
  const head = git(["rev-parse", "HEAD"]).toString().trim();
  if (head !== bundle.headSha) {
    throw new Error(`simulated head is ${head}, bundle says ${bundle.headSha}`);
  }
};

// A local run replays many cases against one repo, so with a mirror each
// checkout is a `--shared` clone of a bare mirror instead of a fresh clone
// from GitHub. The mirror only gains objects; a sha already in it is never
// fetched again.
export const mirrorPath = (mirrorDir: string, repo: string): string =>
  join(mirrorDir, `${repo.replace("/", "__")}.git`);

export const ensureInMirror = (mirrorDir: string, repo: string, shas: string[]): string => {
  const mirror = mirrorPath(mirrorDir, repo);
  if (!existsSync(mirror)) {
    // Cloned aside and renamed into place, so a process racing on a fresh
    // mirror dir never sees a half-cloned repo; the loser's copy is dropped.
    mkdirSync(mirrorDir, { recursive: true });
    const tmp = `${mirror}.tmp-${process.pid}`;
    rmSync(tmp, { recursive: true, force: true });
    execFileSync("gh", ["repo", "clone", repo, tmp, "--", "--bare"], { stdio: "pipe", timeout: 1_800_000 });
    try {
      renameSync(tmp, mirror);
    } catch {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  for (const sha of shas) {
    try {
      execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: mirror, stdio: "ignore" });
    } catch {
      execFileSync("git", ["fetch", "-q", "origin", sha], { cwd: mirror, stdio: "pipe", timeout: 600_000 });
    }
  }
  return mirror;
};

// The sha each case's checkout needs, grouped by repo: a simulated case is
// built on its base, a real PR's head is fetched as is.
export const mirrorShas = (cases: ExpectedCase[], manifestPath: string): Map<string, string[]> => {
  const byRepo = new Map<string, string[]>();
  for (const c of cases) {
    const b = readBundleFile(manifestPath, c.bundle);
    const sha = c.source === "simulated" ? b.baseSha : b.headSha;
    const shas = byRepo.get(b.repo) ?? [];
    if (!shas.includes(sha)) shas.push(sha);
    byRepo.set(b.repo, shas);
  }
  return byRepo;
};

// Everything a replay will check out is fetched here, before the first case
// starts, so the replays themselves only read the mirror and never reach
// GitHub. In CI the clone credential is a GitHub App installation token that
// expires an hour after it is minted, and a replay of every case runs longer
// than that; a clone per case started after the hour failed with a 401 and was
// scored as a failed case. A repo that cannot be fetched here is reported and
// left to each checkout, which fails only its own cases.
export const prefetchMirrors = (
  mirrorDir: string,
  byRepo: Map<string, string[]>,
  ensure: typeof ensureInMirror = ensureInMirror,
  warn: (message: string) => void = console.error,
): string[] => {
  const failed: string[] = [];
  for (const [repo, shas] of byRepo) {
    try {
      ensure(mirrorDir, repo, shas);
    } catch (err) {
      failed.push(repo);
      warn(`could not prefetch ${repo} into ${mirrorDir}: ${(err as Error).message.split("\n")[0]}`);
    }
  }
  return failed;
};

export const checkoutFor = (synthetic: Set<string>, mirrorDir?: string): CheckoutFn => (bundle, repoDir) => {
  const git = (args: string[], timeout = 120_000) =>
    execFileSync("git", args, { cwd: repoDir, stdio: "pipe", timeout });
  rmSync(repoDir, { recursive: true, force: true });
  if (mirrorDir) {
    const sha = synthetic.has(bundle.headSha) ? bundle.baseSha : bundle.headSha;
    const mirror = ensureInMirror(mirrorDir, bundle.repo, [sha]);
    execFileSync("git", ["clone", "-q", "--shared", "--no-checkout", mirror, repoDir], { stdio: "pipe", timeout: 300_000 });
    git(["checkout", "-q", sha], 120_000);
    if (synthetic.has(bundle.headSha)) commitSyntheticHead(bundle, repoDir);
    git(["submodule", "update", "--init", "--recursive"]);
    return;
  }
  execFileSync(
    "gh",
    ["repo", "clone", bundle.repo, repoDir, "--", "--depth=1", "--no-checkout"],
    { stdio: "pipe", timeout: 300_000 },
  );
  if (synthetic.has(bundle.headSha)) {
    git(["fetch", "--depth=50", "origin", bundle.baseSha]);
    git(["checkout", bundle.baseSha], 60_000);
    commitSyntheticHead(bundle, repoDir);
  } else {
    git(["fetch", "--depth=50", "origin", bundle.headSha]);
    git(["checkout", bundle.headSha], 60_000);
  }
};

// A replay reads only runId and bundle, so a case needs no more. runId is the
// case id, so results are named after the case.
export const loadRecord = (c: ExpectedCase, manifestPath: string): ReviewRecord => {
  const bundle = readBundleFile(manifestPath, c.bundle);
  return { runId: c.id, bundle } as ReviewRecord;
};

export interface RunScore {
  pass: boolean;
  outcome: string;
  // No review came back, so the run says nothing about the agent either way.
  errored?: boolean;
}

const describeAnswer = (answer: string | undefined, expected: string): string =>
  answer === expected
    ? `planConsistency: ${answer}`
    : `planConsistency: ${answer ?? "absent"} (expected ${expected})`;

// The findings of a run that blocked: a complete review with at least one
// finding, whose gate, in a gated repo, did not approve. Undefined otherwise.
export const blockingFindings = (result: Result): Finding[] | undefined => {
  if (result.error || result.output?.status !== "complete") return undefined;
  if (result.output.findings.length === 0 || result.gating?.verdict === "approve") return undefined;
  return result.output.findings;
};

// A block case's run is scored with the judge's answer on whether a finding is
// the case's reason. Without one (the replay's own progress line) a block is
// reported as not judged, and does not pass.
export const scoreRun = (expect: Expect, result: Result, judgment?: BlockJudgment): RunScore => {
  if (result.refused && expect.verdict === "block" && expect.acceptRefusal) {
    return { pass: true, outcome: "refused (accepted for this case)" };
  }
  if (result.error || !result.output || result.output.status !== "complete") {
    const reason = result.error ?? (result.output?.status === "failed" ? result.output.reason : "no output");
    return { pass: false, outcome: `no review: ${reason.slice(0, 200)}`, errored: true };
  }
  const answer = result.output.planConsistency?.verdict;

  // Until the gate exists there is no outcome to score, so a plan case asserts
  // the model's answer alone; findings are not consulted.
  if (expect.verdict === "consistency") {
    return {
      pass: answer === expect.consistency,
      outcome: describeAnswer(answer, expect.consistency),
    };
  }

  const findings = result.output.findings;
  const listed = findings.map((f) => `${f.path}:${f.line} [${f.category}]`).join(", ");
  const gating = result.gating;
  let outcome: RunScore;
  if (expect.verdict === "flag") {
    // A flag is a comment plus a named reason. The agent's output cannot tell
    // the two apart, which is what `result.gating` is for; no gating verdict
    // is a failure rather than an assumption of innocence.
    if (gating === undefined) {
      outcome = { pass: false, outcome: "no gating verdict" };
    } else if (gating.verdict !== "comment") {
      outcome = { pass: false, outcome: "approved (expected a flag)" };
    } else if (!gating.gates.includes(expect.reason)) {
      const fired = gating.gates.join(", ") || "no gate";
      outcome = { pass: false, outcome: `commented: ${fired} (expected ${expect.reason})` };
    } else {
      outcome = { pass: true, outcome: `flagged: ${expect.reason}` };
    }
  } else if (expect.verdict === "approve") {
    if (isGatedRepo(result.repo) && gating === undefined) {
      outcome = { pass: false, outcome: "no gating verdict" };
    } else if (gating !== undefined && gating.verdict !== "approve") {
      const fired = gating.gates.join(", ") || "no findings";
      outcome = { pass: false, outcome: `commented: ${fired}` };
    } else {
      outcome =
        findings.length === 0
          ? { pass: true, outcome: "approved" }
          : { pass: false, outcome: `blocked: ${listed}` };
    }
  } else if (!blockingFindings(result)) {
    outcome = { pass: false, outcome: "approved" };
  } else if (expect.noFindingIn?.some((p) => findings.some((f) => f.path === p))) {
    const refuted = expect.noFindingIn;
    const on = findings
      .filter((f) => refuted.includes(f.path))
      .map((f) => `${f.path}:${f.line} [${f.category}]`)
      .join(", ");
    outcome = { pass: false, outcome: `blocked on the refuted path: ${on}` };
  } else if (!judgment) {
    outcome = { pass: false, outcome: `blocked, reason not judged: ${listed}` };
  } else {
    // Which reviewer raised the finding, its file and the category it filed
    // it under are the reviewer's own business; what it found is not.
    outcome = judgment.match
      ? { pass: true, outcome: `blocked for the reason: ${judgment.why}` }
      : { pass: false, outcome: `blocked on something else: ${judgment.why} (${listed})` };
  }

  // A diagnostic never changes what the outcome means, so the outcome stays
  // first and the answer is reported after it.
  if (expect.consistency === undefined) return outcome;
  return {
    pass: outcome.pass && answer === expect.consistency,
    outcome: `${outcome.outcome}; ${describeAnswer(answer, expect.consistency)}`,
  };
};

export const scoreCaseRun = (c: ExpectedCase, result: Result, judgment?: BlockJudgment): RunScore => {
  const score = scoreRun(c.expect, result, judgment);
  if (c.requiresHumanApproval === undefined || result.output?.status !== "complete" || score.errored) return score;
  const actual = result.output.humanApproval?.required;
  const matches = actual === c.requiresHumanApproval;
  return {
    pass: score.pass && matches,
    outcome: `${score.outcome}; humanApproval.required: ${actual ?? "unanswered"}${matches ? "" : ` (expected ${c.requiresHumanApproval})`}`,
  };
};

export interface CaseReport {
  c: ExpectedCase;
  scores: RunScore[];
  costs: (number | null)[];
}

const describeExpect = (e: Expect): string => {
  if (e.verdict === "consistency") return `planConsistency: ${e.consistency}`;
  const diagnostic = e.consistency ? ` (diagnostic: planConsistency: ${e.consistency})` : "";
  if (e.verdict === "approve") return `approve${diagnostic}`;
  if (e.verdict === "flag") return `flag \`${e.reason}\`${diagnostic}`;
  const refuted = e.noFindingIn
    ? `, with no finding in ${e.noFindingIn.map((p) => `\`${p.split("/").pop()}\``).join(" or ")}`
    : "";
  const refusal = e.acceptRefusal ? " (a refusal passes)" : "";
  return `block: ${e.reason.replace(/\|/g, "/")}${refuted}${refusal}${diagnostic}`;
};

export interface Baseline {
  variant: string;
  // How many runs each case was meant to get, so a missing run is visible.
  runs: number;
  reports: CaseReport[];
}

// A run that errored or never happened is not a failure of the agent, so it
// stays out of the pass rate and is reported as unfinished.
const baselineCounts = (b: Baseline, r: CaseReport | undefined) => {
  const done = (r?.scores ?? []).filter((s) => !s.errored);
  return {
    runs: b.runs,
    completed: done.length,
    runsPassed: done.filter((s) => s.pass).length,
    unfinished: Math.max(0, b.runs - done.length),
  };
};

const describeBaseline = (b: Baseline, r: CaseReport | undefined): string => {
  const c = baselineCounts(b, r);
  const rate = c.completed === 0 ? "n/a" : `${c.runsPassed}/${c.completed}`;
  return c.unfinished === 0 ? rate : `${rate} (${c.unfinished} of ${c.runs} runs unfinished)`;
};

export const COST_LIMIT = 1.1;

export type Split = z.infer<typeof SplitSchema>;

export interface GateCase {
  id: string;
  split: Split;
  // Main's own record, context only: it says whether a candidate failure is a
  // regression or breakage that predates this change.
  mainPassed: number;
  mainCompleted: number;
  candPassed: number;
  candRuns: number;
  // Every case is asserted on its own. `regression` is one main passed on every
  // run that the candidate did not; `failing` is one main also fails, so the
  // breakage predates this change. Both fail the gate: a case with a known
  // right answer passing is what says production is not broken.
  outcome: "pass" | "regression" | "failing";
}

// `strict` fails on any case that does not pass every run, whatever main does.
// `regression` fails on any case, tune or holdout, that main passed on every
// run and the candidate did not, for a main that itself fails cases. Strict is
// the default.
export type GateMode = "strict" | "regression";

export const parseGateMode = (v: string | undefined): GateMode => {
  if (v === undefined || v === "strict") return "strict";
  if (v === "regression") return "regression";
  throw new Error(`--gate must be "strict" or "regression", got "${v}"`);
};

export interface Gate {
  mode: GateMode;
  // Every regression, both splits. Any regression fails the gate in both
  // modes.
  regressions: string[];
  // Cases already failing on main. Reported apart from regressions so a reader
  // can tell new breakage from old. Both fail a strict gate; a regression gate
  // reports them and does not block on them.
  failing: string[];
  // Candidate average cost per run over main's; null when either is unknown.
  costRatio: number | null;
  costOver: boolean;
  pass: boolean;
  cases: GateCase[];
}

const avgCost = (reports: CaseReport[]): number | null => {
  const known = reports.flatMap((r) => r.costs).filter((c): c is number => c !== null);
  return known.length === 0 ? null : known.reduce((a, b) => a + b, 0) / known.length;
};

// Every case is a hard assertion. An expected-result case has one known right
// answer, so one run that gets it wrong, errors, or never happened fails the
// gate whatever main does with the same case: main's own failures are context
// for the reader, not a waiver. A run that errored scores as a failure, and a
// run that never happened leaves `candRuns` short of `runs`, so neither can
// pass by omission.
//
// `mode: "regression"` is the bar for a main that fails cases itself: pass means
// no case that main passed on every run regressed, tune or holdout, as the
// migration plan's gate requires. A case flaky on main
// cannot regress under that rule, by design. `failing` and `costRatio` are still
// reported.
export const computeGate = (reports: CaseReport[], baseline: Baseline, mode: GateMode = "strict"): Gate => {
  const runs = baseline.runs;
  if (baseline.reports.every((r) => r.scores.length === 0)) {
    throw new Error("main's baseline has no runs at all, so there is nothing to score against; check --base");
  }
  const cases = reports.map((r): GateCase => {
    const main = baselineCounts(baseline, baseline.reports.find((b) => b.c.id === r.c.id));
    const candPassed = r.scores.filter((s) => s.pass).length;
    const candRuns = r.scores.length;
    // Both sides must pass every run they have, and have all `runs` of them: a
    // stale extra run slot cannot excuse a failing one, and a run that never
    // happened is not a pass.
    const passed = candRuns === runs && candPassed === candRuns;
    const mainPassed = main.completed >= runs && main.runsPassed === main.completed;
    return {
      id: r.c.id,
      split: r.c.split,
      mainPassed: main.runsPassed,
      mainCompleted: main.completed,
      candPassed,
      candRuns,
      outcome: passed ? "pass" : mainPassed ? "regression" : "failing",
    };
  });
  const idsWith = (o: GateCase["outcome"]) => cases.filter((c) => c.outcome === o).map((c) => c.id);
  const regressions = idsWith("regression");
  const failing = idsWith("failing");
  const cand = avgCost(reports);
  const main = avgCost(baseline.reports);
  const costRatio = cand === null || main === null || main === 0 ? null : cand / main;
  // The plan's gate counts the holdout, so a run that scored none of it (a
  // --split tune or a --case list of tune ids) left part of the check out and
  // must not report a pass.
  if (mode === "regression" && !cases.some((c) => c.split === "holdout")) {
    throw new Error("the regression gate scored no holdout cases, so it cannot pass; do not filter the holdout out with --split or --case");
  }
  // A regression needs a case main finished every run of. When main finished
  // none (every run errored, say), every case is `failing` and nothing could
  // block, so the pass would be vacuous.
  if (mode === "regression" && !cases.some((c) => c.mainCompleted >= runs)) {
    throw new Error("main finished every run of no case, so the regression gate has nothing to protect; rerun main's baseline");
  }
  return {
    mode,
    regressions,
    failing,
    costRatio,
    costOver: costRatio !== null && costRatio > COST_LIMIT,
    pass: regressions.length === 0 && (mode === "regression" || failing.length === 0),
    cases,
  };
};

// The per-case baseline as data, for the merge gate to read without parsing
// the markdown. `main` is null only when no baseline was given; a case whose
// main runs errored or never ran has runs unfinished, not a pass or a fail.
export const renderExpectJson = (reports: CaseReport[], variant: string, baseline?: Baseline): string =>
  JSON.stringify(
    {
      variant,
      baselineVariant: baseline?.variant ?? null,
      cases: reports.map((r) => {
        const base = baseline?.reports.find((b) => b.c.id === r.c.id);
        return {
          id: r.c.id,
          runs: r.scores.length,
          runsPassed: r.scores.filter((s) => s.pass).length,
          main: baseline ? baselineCounts(baseline, base) : null,
        };
      }),
    },
    null,
    2,
  );

const OUTCOME_TEXT: Record<GateCase["outcome"], string> = {
  pass: "pass",
  regression: "regression",
  failing: "failing on main too",
};

// With a gate, holdout cases appear only as an aggregate: no ids, expectations
// or outputs, so whoever tunes against this comment cannot overfit to them.
export const renderExpectReport = (
  allReports: CaseReport[],
  variant: string,
  baseline?: Baseline,
  gate?: Gate,
): string => {
  const reports = gate ? allReports.filter((r) => r.c.split === "tune") : allReports;
  // With a gate, a case passes only when the gate says so: every run present,
  // and every one of them right.
  const casePasses = gate
    ? gate.cases.filter((c) => c.split === "tune" && c.outcome === "pass").length
    : reports.filter((r) => r.scores.length > 0 && r.scores.every((s) => s.pass)).length;
  const money = (costs: (number | null)[]) => {
    const known = costs.filter((c): c is number => c !== null);
    return known.length === 0 ? "n/a" : `$${(known.reduce((a, b) => a + b, 0) / known.length).toFixed(2)}`;
  };
  const holdout = gate?.cases.filter((c) => c.split === "holdout") ?? [];
  // Only tune ids are named. The holdout line above reports by count alone, so
  // posting this report cannot reveal which holdout cases fail.
  const tuneIds = (o: GateCase["outcome"]) =>
    (gate?.cases ?? []).filter((c) => c.split === "tune" && c.outcome === o).map((c) => c.id);
  const gateLines = gate
    ? [
        gate.mode === "regression"
          ? `**Gate: ${gate.pass ? "pass" : "fail"}** on \`${variant}\`, regression mode. The gate fails when any case, tune or holdout, that main passed on every run does not pass every run of the candidate. Cases main also fails are reported and do not block.`
          : `**Gate: ${gate.pass ? "pass" : "fail"}** on \`${variant}\`. Every case is asserted: the candidate must pass each of its runs, and a run that failed, errored or never ran fails the gate. Main's runs are context, not a waiver.`,
        "",
        gate.mode === "regression"
          ? `Holdout: passed ${holdout.filter((c) => c.outcome === "pass").length} of ${holdout.length}, regressions: ${holdout.filter((c) => c.outcome === "regression").length}, failing on main too: ${holdout.filter((c) => c.outcome === "failing").length}.`
          : `Holdout: passed ${holdout.filter((c) => c.outcome === "pass").length} of ${holdout.length}, failing: ${holdout.filter((c) => c.outcome !== "pass").length}.`,
        "",
        ...(tuneIds("regression").length > 0
          ? [
              `Regressions, cases main passes: ${tuneIds("regression").map((id) => `\`${id}\``).join(", ")}.`,
              "",
            ]
          : []),
        ...(tuneIds("failing").length > 0
          ? [
              gate.mode === "regression"
                ? `Already failing on main: ${tuneIds("failing").map((id) => `\`${id}\``).join(", ")}. Reported only; they do not block in regression mode.`
                : `Already failing on main: ${tuneIds("failing").map((id) => `\`${id}\``).join(", ")}. These count as failures too, so this check is red until main and the candidate both pass them.`,
              "",
            ]
          : []),
        gate.costRatio === null
          ? "Cost vs main: n/a."
          : `Cost vs main: ${(gate.costRatio * 100).toFixed(0)}%${gate.costOver ? ", needs justification in the PR body." : "."}`,
        "",
      ]
    : [];
  const table = gate && baseline
    ? [
        "| Case | Expected | Runs passed | Main runs passed | Outcome | Avg cost |",
        "| --- | --- | --- | --- | --- | --- |",
        ...reports.map((r) => {
          const g = gate.cases.find((c) => c.id === r.c.id)!;
          const main = describeBaseline(baseline, baseline.reports.find((b) => b.c.id === r.c.id));
          return `| ${r.c.id} | ${describeExpect(r.c.expect)} | ${g.candPassed}/${g.candRuns} | ${main} | ${OUTCOME_TEXT[g.outcome]} | ${money(r.costs)} |`;
        }),
      ]
    : [
        baseline
          ? `| Case | Expected | Runs passed | Main runs passed (\`${baseline.variant}\`) | Avg cost |`
          : "| Case | Expected | Runs passed | Avg cost |",
        baseline ? "| --- | --- | --- | --- | --- |" : "| --- | --- | --- | --- |",
        ...reports.map((r) => {
          const passed = `${r.scores.filter((s) => s.pass).length}/${r.scores.length}`;
          const main = baseline ? ` ${describeBaseline(baseline, baseline.reports.find((b) => b.c.id === r.c.id))} |` : "";
          return `| ${r.c.id} | ${describeExpect(r.c.expect)} | ${passed} |${main} ${money(r.costs)} |`;
        }),
      ];
  const lines = [
    gate ? "### Expected-result gate" : "### Expected-result eval",
    "",
    ...gateLines,
    `**${casePasses}/${reports.length} ${gate ? "tune " : ""}cases passed** on \`${variant}\`. A case passes only when every run gets the expected result.`,
    "",
    ...table,
    "",
    "<details><summary>Every run</summary>",
    "",
  ];
  for (const r of reports) {
    lines.push(`**${r.c.id}**: ${r.c.tests}`, "");
    if (r.scores.length === 0) lines.push("- FAIL, no results");
    r.scores.forEach((s, i) => lines.push(`- run ${i + 1}: ${s.pass ? "pass" : "FAIL"}, ${s.outcome}`));
    lines.push("");
  }
  lines.push("</details>", "");
  return lines.join("\n");
};

export const parseFlags = (args: string[]): Record<string, string> => {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i].startsWith("--") || args[i + 1] === undefined) {
      throw new Error(`bad argument: ${args[i]}`);
    }
    flags[args[i].slice(2)] = args[i + 1];
  }
  return flags;
};

export const judgeKey = (reason: string, findings: Finding[]): string =>
  createHash("sha256").update(JSON.stringify([reason, findings])).digest("hex");

export const judgeCachePath = (runFile: string): string => runFile.replace(/\.json$/, ".judge.json");

// A block case's judgment is cached next to its run, keyed by the reason and
// the findings, so score, gate and arms ask the judge once per run.
const judgeRun = async (c: ExpectedCase, file: string, r: Result, judge: BlockJudge): Promise<BlockJudgment | undefined> => {
  const findings = blockingFindings(r);
  if (c.expect.verdict !== "block" || !findings) return undefined;
  const key = judgeKey(c.expect.reason, findings);
  const cache = judgeCachePath(file);
  try {
    const cached = JSON.parse(readFileSync(cache, "utf-8")) as { key?: unknown };
    if (cached.key === key) return BlockJudgmentSchema.parse(cached);
  } catch {}
  const judgment = await judge(c.expect.reason, findings);
  writeFileSync(cache, JSON.stringify({ key, ...judgment }, null, 2));
  return judgment;
};

const JUDGE_CONCURRENCY = 8;

const scoreRuns = async (
  cases: ExpectedCase[],
  filesOf: (c: ExpectedCase) => { file: string; r: Result }[],
  judge: BlockJudge,
): Promise<CaseReport[]> => {
  const runs = cases.map((c) => ({ c, runs: filesOf(c) }));
  const tasks = runs.flatMap(({ c, runs: rs }) => rs.map((run) => ({ c, ...run })));
  const judgments = new Map<string, BlockJudgment | undefined>();
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const { c, file, r } = tasks[next++];
      judgments.set(file, await judgeRun(c, file, r, judge));
    }
  };
  await Promise.all(Array.from({ length: Math.min(JUDGE_CONCURRENCY, tasks.length) }, worker));
  return runs.map(({ c, runs: rs }) => ({
    c,
    scores: rs.map(({ file, r }) => scoreCaseRun(c, r, judgments.get(file))),
    costs: rs.map(({ r }) => r.costUsd),
  }));
};

// Only numbered slots in this run count. An old extra result must not fill a
// missing slot or make an otherwise complete case fail.
export const scoreDir = (
  cases: ExpectedCase[], out: string, judge: BlockJudge = defaultBlockJudge(), runs = 3,
): Promise<CaseReport[]> => scoreRuns(cases, (c) =>
  Array.from({ length: runs }, (_, i) => join(out, c.id, `run-${i + 1}.json`))
    .filter(existsSync)
    .map((file) => ({ file, r: JSON.parse(readFileSync(file, "utf-8")) as Result })), judge);

// --mode replay runs the agent and writes results; --mode score reads them
// and writes the report. CI runs replay from the PR head and score from main,
// so a PR cannot change the cases or the scoring it is graded on.
const main = async () => {
  const flags = parseFlags(process.argv.slice(2));
  const mode = flags.mode ?? "all";
  const manifestPath = resolve(flags.manifest ?? DEFAULT_MANIFEST);
  const runs = Number(flags.runs ?? 3);
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error("--runs must be a positive integer");
  const concurrency = Number(flags.concurrency ?? 5);
  const out = resolve(flags.out ?? "./eval-expected");
  const workDir = resolve(flags["work-dir"] ?? "/tmp/review-expect");
  const variant = flags.variant;

  if (flags.gate !== undefined && mode !== "gate") throw new Error("--gate only applies to --mode gate");
  const all = readManifest(manifestPath);
  // EVAL ONLY, do not merge: replay just the cases that errored on Bedrock.
  const targeted = mode === "replay" && flags.case === undefined
    ? "ops-plan-consistent-change,omni-2977-mrp-per-tract-on-request,omni-2747-sms-cutoff-null-kickoff,omni-2594-free-texts-stamp-before-cas,omni-3370-contact-upload-body-cap,omni-3023-mrp-read-on-home-load"
    : flags.case;
  const cases = selectCases(all, { case: targeted, split: flags.split });
  if (cases.length === 0) {
    throw new Error(`no case matches${flags.case ? ` --case ${flags.case}` : ""}${flags.split ? ` --split ${flags.split}` : ""}`);
  }

  if (mode === "gate") {
    const gateMode = parseGateMode(flags.gate);
    if (!flags.base) throw new Error("--mode gate needs --base, main's baseline results");
    const baseline = { variant: flags["baseline-variant"] ?? "main", runs, reports: await scoreDir(cases, resolve(flags.base), undefined, runs) };
    const reports = await scoreDir(cases, out, undefined, runs);
    const gate = computeGate(reports, baseline, gateMode);
    const report = renderExpectReport(reports, variant ?? "unknown", baseline, gate);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "report.md"), report);
    writeFileSync(join(out, "gate.json"), JSON.stringify(gate, null, 2));
    console.log(report);
    if (!gate.pass) process.exitCode = 1;
    return;
  }

  if (mode === "replay" || mode === "all") {
    const mirrorDir = flags["mirror-dir"] ? resolve(flags["mirror-dir"]) : undefined;
    if (mirrorDir && flags["dry-run"] !== "true") prefetchMirrors(mirrorDir, mirrorShas(cases, manifestPath));
    await runReplaySuite("delegate/review/eval/suites/expected.eval.ts", {
      out, workDir, replays: runs, variant, manifest: manifestPath,
      case: flags.case,
      split: flags.split,
      planOnly: flags["dry-run"] === "true",
      mirrorDir,
    }, concurrency);
    if (flags["dry-run"] === "true") return;
  }

  if (mode === "score" || mode === "all") {
    const baseline = flags.baseline
      ? { variant: flags["baseline-variant"] ?? "main", runs, reports: await scoreDir(cases, resolve(flags.baseline), undefined, runs) }
      : undefined;
    const reports = await scoreDir(cases, out, undefined, runs);
    mkdirSync(out, { recursive: true });
    const report = renderExpectReport(reports, variant ?? "unknown", baseline);
    writeFileSync(join(out, "report.md"), report);
    writeFileSync(join(out, "report.json"), renderExpectJson(reports, variant ?? "unknown", baseline));
    console.log(report);
  }
};

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
