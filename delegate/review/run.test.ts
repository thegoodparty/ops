import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, realpathSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCallDecision, ToolCallHandler } from "../framework/types";
import { acquireRunLock, agentEnv, alreadyReviewedReply, failureReport, gatingFor, isRefusalRecord, isRetryableFailure, latestCompletedRecord, parseReviewOutput, reviewPass, statusForRecord, statusOnSkip } from "./run";
import { pathGuardHook } from "./guards";
import { normalizeGuardPath } from "../framework/tool-paths";
import { decide } from "./gates";
import { priorFindingsFrom } from "./bundle";
import { ReviewOutputSchema, ReviewRecordSchema, StoredReviewOutputSchema, lockKey, recordKey } from "./schema";
import type { ReviewRecord } from "./schema";

test("gatingFor defaults to off and cannot be loosened by a bad value", () => {
  // `off` is the default in code (decision 13), so a missing or misspelled
  // variable cannot make the bot more able to merge.
  for (const env of [{}, { DELEGATE_GATING_MODE: "" }, { DELEGATE_GATING_MODE: "on" }]) {
    assert.deepEqual(gatingFor("thegoodparty/ops", env), { active: false, mode: "off" });
  }
});

test("gatingFor reads the mode and the repo's adoption together", () => {
  assert.deepEqual(gatingFor("thegoodparty/ops", { DELEGATE_GATING_MODE: "shadow" }), {
    active: true,
    mode: "shadow",
  });
  assert.deepEqual(gatingFor("thegoodparty/ops", { DELEGATE_GATING_MODE: "enforce" }), {
    active: true,
    mode: "enforce",
  });
  // A repo that has not adopted gating keeps today's behaviour even under
  // `enforce`: no plan fetch, no CODEOWNERS read, no verdict change.
  assert.deepEqual(gatingFor("thegoodparty/omni", { DELEGATE_GATING_MODE: "enforce" }), {
    active: false,
    mode: "enforce",
  });
});

test("statusForRecord is unchanged for an ungated comment", () => {
  const record = { action: "commented", gates: [], findings: [{}, {}] } as unknown as ReviewRecord;
  assert.deepEqual(statusForRecord(record), {
    state: "success",
    description: "Commented: 2 finding(s)",
    targetUrl: undefined,
  });
});

test("statusForRecord says what a gated comment was gated on", () => {
  const record = {
    action: "commented",
    gates: ["touches_docs"],
    findings: [],
    gating: { mode: "enforce", flags: ["touches_docs"], baseRef: "main", binding: {}, authority: { checked: true, ownedPaths: [], reason: "" } },
  } as unknown as ReviewRecord;
  assert.equal(statusForRecord(record).description, "Commented: touches_docs");
});

test("statusForRecord reports a shadow run as what it would have done", () => {
  const base = {
    action: "commented",
    gates: [],
    findings: [],
    gating: { mode: "shadow", flags: [], baseRef: "main", binding: {}, authority: { checked: true, ownedPaths: [], reason: "" } },
  } as unknown as ReviewRecord;
  assert.equal(statusForRecord(base).description, "Shadow: would approve");
  const flagged = {
    ...base,
    gates: ["inconsistent"],
    gating: { ...base.gating!, flags: ["inconsistent"] },
  } as unknown as ReviewRecord;
  assert.equal(statusForRecord(flagged).description, "Shadow: would comment (inconsistent)");
});

test("statusForRecord never claims a shadow would approve around unparseable findings", () => {
  // Unparseable findings are a blocker but not a gating flag: they live on
  // `gates`, and `wouldApprove` is false for them. A record with no findings
  // and no `gating.flags` is not therefore a would-approve.
  const base = {
    action: "commented",
    gates: ["unparseable_findings"],
    findings: [],
    gating: { mode: "shadow", flags: [], baseRef: "main", binding: {}, authority: { checked: true, ownedPaths: [], reason: "" } },
  } as unknown as ReviewRecord;
  assert.equal(
    statusForRecord(base).description,
    "Shadow: would comment (unparseable_findings)",
  );
  assert.equal(
    statusForRecord({ ...base, gating: { ...base.gating!, mode: "enforce" } } as unknown as ReviewRecord)
      .description,
    "Commented: unparseable_findings",
  );
});

test("statusForRecord says why when every finding could not be posted", () => {
  // A finding on a path outside the diff blocks the verdict but is never in
  // `record.findings`; a gated record names it on `gates` instead, so the
  // status cannot read as an approval the gate did not make.
  const base = {
    action: "commented",
    gates: ["unplaceable_findings"],
    findings: [],
    gating: { mode: "shadow", flags: [], baseRef: "main", binding: {}, authority: { checked: true, ownedPaths: [], reason: "" } },
  } as unknown as ReviewRecord;
  assert.equal(
    statusForRecord(base).description,
    "Shadow: would comment (unplaceable_findings)",
  );
});

// The record is the machine-readable half of the comment: the findings verdict
// and the gate's verdict are separate fields, so "clean, blocked by the gate"
// is countable without reading English. The field is optional, because "no
// field" (a record written before it existed) is not "no findings".
test("a gated record carries the findings verdict beside the gating result", () => {
  const record = {
    runId: "a0000000-0000-4000-8000-000000000001",
    repo: "thegoodparty/ops",
    prNumber: 42,
    baseSha: "aaaaaa",
    headSha: "bbbbbb",
    trigger: "webhook",
    agentVersion: "1.0.0",
    model: "claude-opus-4-5",
    startedAt: "2024-01-01T00:00:00.000Z",
    finishedAt: "2024-01-01T00:01:00.000Z",
    wallTimeMs: 60000,
    costUsd: null,
    bundle: {
      repo: "thegoodparty/ops",
      prNumber: 42,
      baseRef: "main",
      baseSha: "aaaaaa",
      headSha: "bbbbbb",
      author: "swain",
      title: "A PR with no plan line",
      body: "No plan here.",
      diff: "diff --git a/foo.ts b/foo.ts\n",
      changedFiles: ["foo.ts"],
      priorFindings: [],
    },
    output: { status: "complete", humanApproval: { required: false }, findings: [], summary: "No blocking issues." },
    verdict: "comment",
    action: "commented",
    gates: ["no_binding"],
    findingsVerdict: "none",
    gating: {
      mode: "enforce",
      binding: {},
      baseRef: "main",
      authority: { checked: true, ownedPaths: [], reason: "" },
      flags: ["no_binding"],
    },
    findings: [],
    droppedFindings: [],
  };
  const parsed = ReviewRecordSchema.parse(record);
  assert.equal(parsed.findingsVerdict, "none");
  assert.deepEqual(parsed.gating?.flags, ["no_binding"]);

  const { findingsVerdict: _omitted, ...older } = record;
  assert.equal(ReviewRecordSchema.parse(older).findingsVerdict, undefined);
});


// The bug this pins: `statusForRecord` knew what a gated comment was gated on,
// but the terminal status re-derived its own "Commented: N finding(s)" string,
// so the description a reader actually sees never mentioned the gate. One
// source, asked by every path that reports the outcome.
test("the terminal status is rendered by statusForRecord", () => {
  const source = readFileSync(join(__dirname, "run.ts"), "utf-8");
  const marker = source.indexOf("terminal status failed");
  assert.ok(marker > 0, "expected the terminal status call");
  const call = source.slice(source.lastIndexOf("postStatus", marker), marker);
  assert.match(call, /statusForRecord\(record/);
  assert.equal(source.includes("Commented: ${findingCount}"), false);
});

test("agentEnv strips every credential the worker holds", () => {
  const env = agentEnv({
    PATH: "/usr/bin",
    HOME: "/home/agent",
    ANTHROPIC_API_KEY: "sk-ant",
    GITHUB_TOKEN: "ghs_1",
    GITHUB_APP_PRIVATE_KEY: "pem",
    REVIEWER_GITHUB_TOKEN: "ghs_2",
    REVIEWER_APP_PRIVATE_KEY: "pem",
    SLACK_BOT_TOKEN: "xoxb",
    CLICKUP_API_TOKEN: "pk",
    GRAFANA_SERVICE_ACCOUNT_TOKEN: "glsa",
    AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/x",
    AWS_DEFAULT_REGION: "us-west-2",
    AGENT_JOB: "{}",
    GH_TOKEN: "ghs_3",
  });
  assert.deepEqual(Object.keys(env).sort(), [
    "ANTHROPIC_API_KEY",
    "AWS_DEFAULT_REGION",
    "HOME",
    "PATH",
  ]);
});

test("agentEnv drops anything it was not told about", () => {
  const env = agentEnv({
    DATABRICKS_TOKEN: "dapi",
    AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials",
    SOME_NEW_SECRET: "x",
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8000",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    ANTHROPIC_MODEL: "claude-sonnet-5-5",
    AWS_PROFILE: "admin",
    AWS_ACCESS_KEY_ID: "AKIA...",
  });
  // **Nothing at all crosses.** The list mixes three kinds of refusal on purpose.
  // The credential-ish ones (`DATABRICKS_TOKEN`, `SOME_NEW_SECRET`) are refusals
  // because this is an allowlist, not a denylist. The `CLAUDE_` / `DISABLE_`
  // prefixes and `ANTHROPIC_MODEL` are the Claude CLI's own knobs, which nothing
  // here reads. The credential-provider names are refused on purpose: a child that
  // could read role credentials would undo the separate principal S7 creates.
  assert.deepEqual(Object.keys(env), []);
});

test("agentEnv keeps the provider key and the process names, and no credential path", () => {
  // The other half: what does cross, and the shape it is shaped for. A bearer
  // token for a non-role principal is added here by name (S7), not by prefix, so
  // there is no path by which a credential the worker holds arrives without
  // someone adding it to this list in a reviewed diff.
  const env = agentEnv({
    PATH: "/usr/bin",
    HOME: "/home/agent",
    ANTHROPIC_API_KEY: "sk-ant",
    AWS_REGION: "us-west-2",
    AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/x",
    GH_TOKEN: "ghs_1",
  });
  assert.deepEqual(Object.keys(env).sort(), ["ANTHROPIC_API_KEY", "AWS_REGION", "HOME", "PATH"]);
});

test("agentEnv passes the three new provider names, and never the role ARN or a credential path", () => {
  const env = agentEnv({
    AWS_BEARER_TOKEN_BEDROCK: "bedrock-api-key-x",
    FIREWORKS_API_KEY: "fw",
    DELEGATE_BEDROCK_PROFILES: "{}",
    DELEGATE_BEDROCK_ROLE_ARN: "arn:aws:iam::1:role/r",
    AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/x",
    AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials",
    AWS_PROFILE: "admin",
    AWS_ACCESS_KEY_ID: "AKIA",
    AWS_SECRET_ACCESS_KEY: "s",
    AWS_SESSION_TOKEN: "t",
  });
  assert.deepEqual(Object.keys(env).sort(), ["AWS_BEARER_TOKEN_BEDROCK", "DELEGATE_BEDROCK_PROFILES", "FIREWORKS_API_KEY"]);
});

const sessionPass = (deps: Partial<Parameters<typeof reviewPass>[1]>, seen: { env: unknown[]; spawned: number }) =>
  reviewPass(passBundle(), {
    cwd: mkdtempSync(join(tmpdir(), "review-pass-")),
    run: async (config, _, overrides) => {
      seen.spawned++;
      seen.env.push(overrides.env);
      return config.name === "postmortem-selector"
        ? { agent: config.name, output: '{"ids":[]}', durationMs: 1 }
        : { agent: config.name, output: JSON.stringify(clean), durationMs: 1, costUsd: 0.1 };
    },
    ...deps,
  });

test("with the role ARN set, the child env carries the minted token and no AWS key or the ARN", async () => {
  const seen = { env: [] as unknown[], spawned: 0 };
  const mints: string[][] = [];
  const pass = await sessionPass(
    {
      env: {
        PATH: "/usr/bin",
        DELEGATE_BEDROCK_ROLE_ARN: "arn:aws:iam::1:role/r",
        AWS_ACCESS_KEY_ID: "AKIA",
        AWS_SECRET_ACCESS_KEY: "s",
        AWS_SESSION_TOKEN: "t",
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/x",
      },
      mintToken: async (arn, name) => {
        mints.push([arn, name]);
        return "bedrock-api-key-minted";
      },
    },
    seen,
  );
  assert.equal(pass.status, "complete");
  assert.deepEqual(mints, [["arn:aws:iam::1:role/r", "review-42"]], "minted once for the whole pass");
  assert.ok(seen.spawned >= 2);
  for (const env of seen.env as Record<string, string>[]) {
    assert.deepEqual(env, { PATH: "/usr/bin", AWS_BEARER_TOKEN_BEDROCK: "bedrock-api-key-minted" });
  }
});

test("with no role ARN there is no STS call and the env is what it was", async () => {
  const seen = { env: [] as unknown[], spawned: 0 };
  const pass = await sessionPass(
    {
      env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk" },
      mintToken: async () => {
        throw new Error("must not be called");
      },
    },
    seen,
  );
  assert.equal(pass.status, "complete");
  for (const env of seen.env as Record<string, string>[]) assert.deepEqual(env, { PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk" });
});

test("an STS failure fails the run before anything spawns", async () => {
  const seen = { env: [] as unknown[], spawned: 0 };
  const pass = await sessionPass(
    {
      env: { DELEGATE_BEDROCK_ROLE_ARN: "arn:aws:iam::1:role/r" },
      mintToken: async () => {
        throw new Error("AccessDenied: not authorized to assume");
      },
    },
    seen,
  );
  assert.equal(pass.status, "failed");
  if (pass.status === "failed") assert.match(pass.reason, /bedrock token mint failed: AccessDenied/);
  assert.equal(seen.spawned, 0);
});

// A guard is asked about one tool call, so the helper builds the call and reads
// the contract's own decision.
const guardCall = async (guard: ToolCallHandler, tool: string, input: unknown) =>
  guard({ toolName: tool, input: input as Record<string, unknown> });

const denied = (out: ToolCallDecision) => out.decision === "deny";

test("pathGuardHook confines Read/Grep/Glob to the review checkout", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review-guard-")));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.ts"), "x");
  const hook = pathGuardHook(root);

  assert.equal(denied(await guardCall(hook, "Read", { file_path: join(root, "src/a.ts") })), false);
  assert.equal(denied(await guardCall(hook, "Read", { file_path: "src/a.ts" })), false);
  assert.equal(denied(await guardCall(hook, "Grep", { pattern: "x", path: root })), false);
  assert.equal(denied(await guardCall(hook, "Glob", { pattern: "**/*.ts" })), false);

  assert.equal(denied(await guardCall(hook, "Read", { file_path: "/proc/1/environ" })), true);
  assert.equal(denied(await guardCall(hook, "Read", { file_path: "../../etc/passwd" })), true);
  assert.equal(denied(await guardCall(hook, "Grep", { pattern: "x", path: "/" })), true);
  assert.equal(denied(await guardCall(hook, "Glob", { pattern: "*", path: "/proc" })), true);
  // A tool the guard does not police is allowed through, input and all.
  assert.equal(denied(await guardCall(hook, "Task", { prompt: "/proc/1/environ" })), false);
});

// The adversarial table from `docs/delegate-harness-migration.md`, section 3.
// The `@` and unicode-space rows are the normalisation: before it, both were a
// string the prefix test read as somewhere else, and the file tool underneath
// (pi's, whose `resolveToCwd` strips `@` and folds unicode spaces) would open
// the path the guard had just compared. Each row is its own test so a failure
// names the bypass rather than one big assertion's line number.
test("pathGuard allows a path inside the checkout", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review-guard-")));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.ts"), "x");
  const guard = pathGuardHook(root);
  assert.deepEqual(await guardCall(guard, "Read", { file_path: "src/a.ts" }), { decision: "allow" });
});

test("pathGuard denies an absolute path outside the checkout", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review-guard-")));
  const guard = pathGuardHook(root);
  assert.equal(denied(await guardCall(guard, "Read", { file_path: "/proc/1/environ" })), true);
});

test("pathGuard denies a relative traversal out of the checkout", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review-guard-")));
  const guard = pathGuardHook(root);
  assert.equal(denied(await guardCall(guard, "Read", { file_path: "../../etc/passwd" })), true);
});

test("pathGuard denies an @-prefixed absolute path", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review-guard-")));
  const guard = pathGuardHook(root);
  assert.equal(denied(await guardCall(guard, "Read", { file_path: "@/etc/hostname" })), true);
});

test("pathGuard denies an @-prefixed traversal", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review-guard-")));
  const guard = pathGuardHook(root);
  assert.equal(denied(await guardCall(guard, "Read", { file_path: "@../../etc/passwd" })), true);
});

test("pathGuard denies a path with a leading unicode space", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review-guard-")));
  const guard = pathGuardHook(root);
  for (const space of ["\u00a0", "\u2007", "\u202f", "\u3000"]) {
    assert.equal(
      denied(await guardCall(guard, "Read", { file_path: `${space}/etc/hostname` })),
      true,
      `U+${space.codePointAt(0)!.toString(16)}`,
    );
  }
});

test("pathGuard denies a symlink inside the checkout that points outside it", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review-guard-")));
  symlinkSync("/etc", join(root, "etc-link"));
  const guard = pathGuardHook(root);
  // Both spellings: the absolute path to the link and the checkout-relative
  // one. `realpath` is what makes either of them a denial, which is why
  // dropping it is a bypass and not a tidy-up.
  assert.equal(denied(await guardCall(guard, "Read", { file_path: join(root, "etc-link/hostname") })), true);
  assert.equal(denied(await guardCall(guard, "Read", { file_path: "etc-link/hostname" })), true);
});

test("pathGuard does not read a sibling of the checkout as inside it", async () => {
  // The `root + sep` comparison: `/checkout-evil` starts with `/checkout` and
  // is a different directory. A bare `startsWith(root)` passes it.
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "review-guard-")));
  const root = join(parent, "checkout");
  const evil = join(parent, "checkout-evil");
  mkdirSync(root);
  mkdirSync(evil);
  const guard = pathGuardHook(root);
  assert.equal(denied(await guardCall(guard, "Read", { file_path: join(evil, "a.ts") })), true);
});

test("pathGuard denies a symlink reached only by the literal, unprefixed spelling", async () => {
  // Review finding on this PR's first push, and it was right: a PR author
  // controls the checkout, so they can commit a symlink *named* `@l` (or
  // `<nbsp>m`) pointing anywhere, have the model ask for `@l/proc/1/environ`,
  // and have a guard that tests only the normalised `l/proc/1/environ` find a
  // path that does not exist — inside the prefix, so **allow** — while the tool
  // opens the literal `@l/…` through the link and reads the worker's environ.
  //
  // Neither plain `l` nor plain `m` exists here on purpose: that is what makes
  // these rows fail if the literal spelling stops being checked.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review-guard-")));
  symlinkSync("/", join(root, "@l"));
  symlinkSync("/", join(root, "\u00a0m"));
  const guard = pathGuardHook(root);

  assert.equal(denied(await guardCall(guard, "Read", { file_path: "@l/proc/1/environ" })), true);
  assert.equal(denied(await guardCall(guard, "Read", { file_path: "\u00a0m/proc/1/environ" })), true);
  // An `@`-prefixed path that stays inside is still allowed, so the strip did
  // not simply turn every `@` argument into a denial.
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.ts"), "x");
  assert.equal(denied(await guardCall(guard, "Read", { file_path: "@src/a.ts" })), false);
});

test("pathGuard denies a symlink reached only by its normalised spelling", async () => {
  // The mirror image, for the period after S5 when the tools do their own
  // normalising: a link named `l` with the model asking for `@l/...` normalises
  // to `l/...`, which is outside. Checking both spellings covers both harnesses
  // rather than guessing which one is underneath.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review-guard-")));
  symlinkSync("/", join(root, "l"));
  const guard = pathGuardHook(root);
  assert.equal(denied(await guardCall(guard, "Read", { file_path: "@l/proc/1/environ" })), true);
});

test("normalizeGuardPath strips one leading @ and every unicode space", () => {
  assert.equal(normalizeGuardPath("src/a.ts"), "src/a.ts");
  assert.equal(normalizeGuardPath("@src/a.ts"), "src/a.ts");
  assert.equal(normalizeGuardPath("@@src/a.ts"), "@src/a.ts");
  assert.equal(normalizeGuardPath("\u00a0/etc/hostname"), "/etc/hostname");
  assert.equal(normalizeGuardPath("src/a\u00a0b.ts"), "src/ab.ts");
});

const recordStub = (action: ReviewRecord["action"], finishedAt: string): ReviewRecord =>
  ({ action, finishedAt, findings: [] }) as unknown as ReviewRecord;

test("latestCompletedRecord skips failed runs", () => {
  const records = [
    recordStub("commented", "2026-01-01T00:00:00Z"),
    recordStub("failed", "2026-01-02T00:00:00Z"),
  ];
  assert.equal(latestCompletedRecord(records)?.action, "commented");
  assert.equal(latestCompletedRecord([recordStub("failed", "2026-01-02T00:00:00Z")]), undefined);
});

test("parseReviewOutput prefers structured output", () => {
  const out = parseReviewOutput({
    structuredOutput: { status: "complete", humanApproval: { required: false }, findings: [], summary: "No blocking issues." },
    output: "not json",
  });
  assert.deepEqual(out, {
    output: { status: "complete", humanApproval: { required: false }, findings: [], summary: "No blocking issues." },
    droppedFindingCount: 0,
  });
});

test("parseReviewOutput falls back to the text result", () => {
  const out = parseReviewOutput({
    output: JSON.stringify({ status: "failed", reason: "scout failed" }),
  });
  assert.deepEqual(out, {
    output: { status: "failed", reason: "scout failed" },
    droppedFindingCount: 0,
  });
});

test("parseReviewOutput rejects a verdict the agent is not allowed to emit", () => {
  const out = parseReviewOutput({
    structuredOutput: { status: "complete", humanApproval: { required: false }, verdict: "approve", findings: [{ path: "a.ts" }] },
    output: "",
  });
  assert.ok("error" in out);
  assert.match(out.error, /failed schema/);
});

test("parseReviewOutput keeps a valid planConsistency on the tolerant path", () => {
  const answer = {
    verdict: "inconsistent",
    reasoning: "the plan names worker.ts",
    departure: { plan: "raise the worker log group's retention", diff: "rewrites the playwright bucket" },
  };
  const kept = parseReviewOutput({
    output: JSON.stringify({ status: "complete", humanApproval: { required: false }, findings: [], summary: "No blocking issues.", planConsistency: answer }),
  });
  assert.ok(!("error" in kept));
  assert.deepEqual(kept.output, {
    status: "complete",
    humanApproval: { required: false },
    findings: [],
    summary: "No blocking issues.",
    planConsistency: answer,
  });

  const unclear = {
    verdict: "unclear",
    reasoning: "the plan names no address",
    uncertainty: { unknown: "whether the task has a stable address", settle: "the task's service registration" },
  };
  const keptUnclear = parseReviewOutput({
    output: JSON.stringify({ status: "complete", humanApproval: { required: false }, findings: [], summary: "No blocking issues.", planConsistency: unclear }),
  });
  assert.ok(!("error" in keptUnclear));
  assert.ok(keptUnclear.output?.status === "complete");
  assert.deepEqual(keptUnclear.output.planConsistency, unclear);

  // An absent answer is still a complete review: an ungated run never asks the
  // question, and a gated one treats no answer as its own flag.
  const absent = parseReviewOutput({
    output: JSON.stringify({ status: "complete", humanApproval: { required: false }, findings: [], summary: "No blocking issues." }),
  });
  assert.ok(!("error" in absent));
  assert.deepEqual(absent.output, { status: "complete", humanApproval: { required: false }, findings: [], summary: "No blocking issues." });
});

// ops#414's review 5701013152 is the case this exists for: an `inconsistent`
// with no plan sentence and no hunk cannot be checked or rebutted. The schema
// requires the justification, so the answer is rejected and the run retries
// instead of posting the bare verdict.
test("parseReviewOutput rejects a verdict without its justification", () => {
  const withoutDeparture = parseReviewOutput({
    output: JSON.stringify({
      status: "complete",
      humanApproval: { required: false },
      findings: [],
      summary: "No blocking issues.",
      planConsistency: { verdict: "inconsistent", reasoning: "the plan names worker.ts" },
    }),
  });
  assert.ok("error" in withoutDeparture);
  assert.match(withoutDeparture.error, /planConsistency failed schema/);
  assert.match(withoutDeparture.error, /departure/);

  const withoutUncertainty = parseReviewOutput({
    output: JSON.stringify({
      status: "complete",
      humanApproval: { required: false },
      findings: [],
      summary: "No blocking issues.",
      planConsistency: { verdict: "unclear", reasoning: "not enough detail" },
    }),
  });
  assert.ok("error" in withoutUncertainty);
  assert.match(withoutUncertainty.error, /uncertainty/);

  // The same through the structured-output path the SDK supplies, so the rule
  // does not depend on which parse path the run happens to take.
  const structured = parseReviewOutput({
    structuredOutput: {
      status: "complete",
      humanApproval: { required: false },
      findings: [],
      summary: "No blocking issues.",
      planConsistency: { verdict: "inconsistent", reasoning: "the plan names worker.ts" },
    },
    output: "",
  });
  assert.ok("error" in structured);
  assert.match(structured.error, /departure/);

  // Half a justification is not one: an empty string fails the same way.
  const emptyHalf = parseReviewOutput({
    output: JSON.stringify({
      status: "complete",
      humanApproval: { required: false },
      findings: [],
      summary: "No blocking issues.",
      planConsistency: { verdict: "inconsistent", reasoning: "r", departure: { plan: "p", diff: "" } },
    }),
  });
  assert.ok("error" in emptyHalf);
});
// The model-output schema is strict and the record schema is not, and the pair
// is what makes this a rule rather than a migration: a run cannot post a bare
// verdict, and a record written before the requirement still parses and
// replays.
test("a stored answer written before the requirement still parses; new output does not", () => {
  const legacy = {
    status: "complete",
    humanApproval: { required: false },
    findings: [],
    summary: "Reviewed the change.",
    planConsistency: { verdict: "inconsistent", reasoning: "the plan names worker.ts" },
  };
  assert.equal(StoredReviewOutputSchema.safeParse(legacy).success, true);
  assert.equal(ReviewOutputSchema.safeParse(legacy).success, false);

  const justified = {
    ...legacy,
    planConsistency: {
      verdict: "inconsistent",
      reasoning: "the plan names worker.ts",
      departure: { plan: "keep worker.ts", diff: "rewrites the playwright bucket" },
    },
  };
  assert.equal(StoredReviewOutputSchema.safeParse(justified).success, true);
  assert.equal(ReviewOutputSchema.safeParse(justified).success, true);
});

test("only stored reviews may omit humanApproval", () => {
  const legacy = { status: "complete", findings: [], summary: "Reviewed the change." };
  assert.equal(StoredReviewOutputSchema.safeParse(legacy).success, true);
  assert.equal(ReviewOutputSchema.safeParse(legacy).success, false);
});

test("parseReviewOutput rejects a missing or malformed humanApproval", () => {
  const cases: Array<{ label: string; approval: unknown }> = [
    { label: "missing", approval: undefined },
    { label: "null", approval: null },
    { label: "a bare boolean", approval: false },
    { label: "an unknown discriminant", approval: { required: "no" } },
    { label: "true without a reason", approval: { required: true } },
    { label: "true with an empty reason", approval: { required: true, reason: "" } },
    { label: "true with a whitespace reason", approval: { required: true, reason: "   " } },
  ];
  for (const { label, approval } of cases) {
    const answer = { status: "complete", findings: [], summary: "No blocking issues.", ...(approval !== undefined ? { humanApproval: approval } : {}) };
    const tolerant = parseReviewOutput({ output: JSON.stringify(answer) });
    assert.ok("error" in tolerant, `${label}: the tolerant path must reject it`);
    assert.match(tolerant.error, /humanApproval failed schema/);

    const structured = parseReviewOutput({ structuredOutput: answer, output: "" });
    assert.ok("error" in structured, `${label}: the structured path must reject it`);
  }
});

test("parseReviewOutput finds the JSON when the model wraps it in prose", () => {
  const out = parseReviewOutput({
    output: `All four deep-reviewers returned zero findings. Every lead was falsified:

1. **Thing**: not a bug {see line 3}

{"status":"complete","humanApproval":{"required":false},"findings":[],"summary":"Reviewed the \\"diff\\"; clean."}

Done.`,
  });
  assert.deepEqual(out, {
    output: {
      status: "complete",
      humanApproval: { required: false },
      findings: [],
      summary: 'Reviewed the "diff"; clean.',
    },
    droppedFindingCount: 0,
  });
});

test("parseReviewOutput ignores an unmatched quote in the prose", () => {
  const out = parseReviewOutput({
    output: `Here's the "result:\n{"status":"complete","humanApproval":{"required":false},"findings":[],"summary":"No blocking issues."}`,
  });
  assert.deepEqual(out, {
    output: { status: "complete", humanApproval: { required: false }, findings: [], summary: "No blocking issues." },
    droppedFindingCount: 0,
  });
});

test("parseReviewOutput survives an unmatched brace in the prose", () => {
  const out = parseReviewOutput({
    output: "the handler `function f() {` returns early, so no finding.\n\n" +
      '{"status":"complete","humanApproval":{"required":false},"findings":[],"summary":"No blocking issues."}',
  });
  assert.deepEqual(out, {
    output: { status: "complete", humanApproval: { required: false }, findings: [], summary: "No blocking issues." },
    droppedFindingCount: 0,
  });
});

test("parseReviewOutput reports non-JSON text", () => {
  const out = parseReviewOutput({ output: "I approve this PR." });
  assert.ok("error" in out);
  assert.match(out.error, /no JSON/);
});

const goodFinding = {
  path: "src/a.ts",
  line: 3,
  body: "A real bug.",
  category: "bugs",
  confidence: "high",
};

test("parseReviewOutput drops one bad finding instead of the whole review", () => {
  const out = parseReviewOutput({
    structuredOutput: {
      status: "complete",
      humanApproval: { required: true, reason: "  Changes employee access  " },
      findings: [goodFinding, { path: "src/b.ts", line: -1, category: "nope" }],
      summary: "One real issue.",
    },
    output: "",
  });
  assert.ok(!("error" in out));
  assert.equal(out.droppedFindingCount, 1);
  assert.equal(out.output.status, "complete");
  if (out.output.status === "complete") {
    assert.equal(out.output.findings.length, 1);
    assert.deepEqual(out.output.humanApproval, { required: true, reason: "Changes employee access" });
    assert.equal(out.output.findings[0].path, "src/a.ts");
  }
});

test("parseReviewOutput keeps a summary with no valid findings", () => {
  const out = parseReviewOutput({
    structuredOutput: {
      status: "complete",
      humanApproval: { required: false },
      findings: [{ path: "src/b.ts", line: -1 }],
      summary: "Reviewed and found nothing to post.",
    },
    output: "",
  });
  assert.ok(!("error" in out));
  assert.equal(out.droppedFindingCount, 1);
  assert.deepEqual(out.output, {
    status: "complete",
    humanApproval: { required: false },
    findings: [],
    summary: "Reviewed and found nothing to post.",
  });
});

test("parseReviewOutput fails only when there is no finding and no summary", () => {
  const out = parseReviewOutput({
    structuredOutput: { status: "complete", humanApproval: { required: false }, findings: [{ path: "a.ts" }] },
    output: "",
  });
  assert.ok("error" in out);
});

test("parseReviewOutput accepts valid findings without a summary", () => {
  const out = parseReviewOutput({
    structuredOutput: { status: "complete", humanApproval: { required: false }, findings: [goodFinding] },
    output: "",
  });
  assert.ok(!("error" in out));
  assert.equal(out.output.status, "complete");
  if (out.output.status === "complete") assert.equal(out.output.findings.length, 1);
});

test("parseReviewOutput counts a non-array findings value as one bad finding", () => {
  const out = parseReviewOutput({
    structuredOutput: { status: "complete", humanApproval: { required: false }, findings: "oops", summary: "No blocking issues." },
    output: "",
  });
  assert.ok(!("error" in out));
  assert.equal(out.droppedFindingCount, 1);
  assert.deepEqual(out.output, { status: "complete", humanApproval: { required: false }, findings: [], summary: "No blocking issues." });
});

test("parseReviewOutput does not approve when findings is missing", () => {
  const out = parseReviewOutput({
    structuredOutput: { status: "complete", humanApproval: { required: false }, summary: "looks clean to me" },
    output: "",
  });
  assert.ok(!("error" in out));
  assert.equal(out.droppedFindingCount, 1);
  assert.deepEqual(out.output, {
    status: "complete",
    humanApproval: { required: false },
    findings: [],
    summary: "looks clean to me",
  });
});

test("parseReviewOutput prefers an earlier strict object over a trailing summary-only one", () => {
  const out = parseReviewOutput({
    output: `{"status":"complete","humanApproval":{"required":false},"findings":[${JSON.stringify(goodFinding)}],"summary":"one real bug"}\n{"status":"complete","humanApproval":{"required":false},"summary":"No blocking issues."}`,
  });
  assert.ok(!("error" in out));
  assert.equal(out.droppedFindingCount, 0);
  assert.equal(out.output.status, "complete");
  if (out.output.status === "complete") {
    assert.equal(out.output.findings.length, 1);
    assert.equal(out.output.findings[0].path, "src/a.ts");
    assert.equal(out.output.summary, "one real bug");
    assert.deepEqual(out.output.humanApproval, { required: false });
  }
});

test("parseReviewOutput prefers a findings array over a trailing bare summary", () => {
  const malformed = { ...goodFinding, line: -1 };
  const out = parseReviewOutput({
    output: `{"status":"complete","humanApproval":{"required":false},"findings":[${JSON.stringify(malformed)}],"summary":"a lossy summary"}\n{"status":"complete","humanApproval":{"required":false},"summary":"No blocking issues."}`,
  });
  assert.ok(!("error" in out));
  assert.equal(out.droppedFindingCount, 1);
  assert.equal(out.output.status, "complete");
  if (out.output.status === "complete") assert.equal(out.output.summary, "a lossy summary");
});

// Run 24fa5369 on omni#4394: the subagents confirmed a blocker, and the final
// answer was this. It must never reach GitHub as a review.
test("parseReviewOutput rejects the placeholder answer omni#4394 posted", () => {
  const out = parseReviewOutput({
    structuredOutput: {
      status: "complete",
      humanApproval: { required: false },
      findings: [{ path: "x", line: 1, body: "x", category: "bugs", confidence: "high" }],
      summary: "x",
    },
    output: "",
  });
  assert.ok("error" in out);
  assert.match(out.error, /placeholder: summary "x"/);
});

test("parseReviewOutput rejects a one-word summary with no findings, which would otherwise approve", () => {
  const out = parseReviewOutput({
    structuredOutput: { status: "complete", humanApproval: { required: false }, findings: [], summary: "x" },
    output: "",
  });
  assert.ok("error" in out);
  assert.match(out.error, /placeholder/);
});

test("parseReviewOutput rejects a finding whose body is one word", () => {
  const out = parseReviewOutput({
    structuredOutput: {
      status: "complete",
      humanApproval: { required: false },
      findings: [{ ...goodFinding, body: "x" }],
      summary: "One blocker in the guard.",
    },
    output: "",
  });
  assert.ok("error" in out);
  assert.match(out.error, /placeholder: finding body "x" at src\/a.ts:3/);
});

test("parseReviewOutput still passes a failed answer through, whatever its length", () => {
  const out = parseReviewOutput({ structuredOutput: { status: "failed", reason: "timeout" }, output: "" });
  assert.ok(!("error" in out));
  assert.equal(out.output.status, "failed");
});

// --- the shared review pass ---
//
// `reviewPass` is the loop production and the eval both run, so these exercise it
// through its injected `run` rather than reading `run.ts`'s text: a source
// assertion survives any reformatting and misses a semantic change.

const passBundle = (): ReviewRecord["bundle"] => ({
  repo: "thegoodparty/ops",
  prNumber: 42,
  baseRef: "main",
  baseSha: "aaaaaa",
  headSha: "bbbbbb",
  author: "swain",
  title: "t",
  body: "A real bug.",
  diff: "diff --git a/foo.ts b/foo.ts\n--- a/foo.ts\n+++ b/foo.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n",
  changedFiles: ["foo.ts"],
  priorFindings: [],
});

const clean = { status: "complete" as const, humanApproval: { required: false }, findings: [], summary: "No blocking issues." };

// A schema mismatch arrives from the call layer as `error_agent` with the
// conversation attached, so the repair turn keys on the conversation and not on
// the subtype alone; reading the subtype alone made the turn unreachable for the
// one failure it exists for.
test("a schema failure the model can be asked about again is repaired, and both calls are billed", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "review-pass-"));
  const pass = await reviewPass(passBundle(), {
    cwd,
    repair: true,
    run: async (config, _, overrides) => {
      if (config.name === "postmortem-selector") return { agent: config.name, output: '{"ids":[]}', durationMs: 1 };
      if (overrides.continuation) {
        assert.equal(overrides.continuation.length, 1);
        return { agent: config.name, output: JSON.stringify(clean), durationMs: 1, costUsd: 0.5 };
      }
      return {
        agent: config.name, output: "not an object at all", durationMs: 1,
        costUsd: 0.25, errorSubtype: "error_agent",
        messages: [{ role: "user", content: "review this" }],
      };
    },
  });

  assert.equal(pass.status, "complete");
  // The understated-cost bug: a repaired run has to record both calls.
  assert.equal(pass.costUsd, 0.75);
});

// The failed run's `output` is the call layer's error message, not the answer:
// a repair prompt that quoted it asked the model to fix text it never wrote.
test("the repair prompt quotes the answer the model wrote, not the error", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "review-pass-"));
  let prompt = "";
  const written = '{"status":"complete"} Wait, corrected: {"status":"complete","findings":[]}';
  const pass = await reviewPass(passBundle(), {
    cwd,
    repair: true,
    run: async (config, message, overrides) => {
      if (config.name === "postmortem-selector") return { agent: config.name, output: '{"ids":[]}', durationMs: 1 };
      if (overrides.continuation) {
        prompt = message;
        return { agent: config.name, output: JSON.stringify(clean), durationMs: 1 };
      }
      return {
        agent: config.name, output: "Agent error: No object generated: could not parse the response.",
        durationMs: 1, errorSubtype: "error_agent", rawText: written,
        messages: [{ role: "user", content: "review this" }],
      };
    },
  });

  assert.equal(pass.status, "complete");
  assert.ok(
    prompt.includes(`The output that failed (truncated if long):\n${written}`),
    "the model's own answer is quoted as the output that failed",
  );
});

test("a placeholder answer fails the pass instead of becoming a review", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "review-pass-"));
  const placeholder = {
    status: "complete",
    humanApproval: { required: false },
    findings: [{ path: "x", line: 1, body: "x", category: "bugs", confidence: "high" }],
    summary: "x",
  };
  const pass = await reviewPass(passBundle(), {
    cwd,
    repair: true,
    run: async (config) =>
      config.name === "postmortem-selector"
        ? { agent: config.name, output: '{"ids":[]}', durationMs: 1 }
        : { agent: config.name, output: JSON.stringify(placeholder), structuredOutput: placeholder, durationMs: 1, costUsd: 0.56 },
  });

  assert.equal(pass.status, "failed");
  if (pass.status === "failed") assert.match(pass.reason, /placeholder/);
  assert.equal(pass.costUsd, 0.56);
});

// What Bedrock's repair turns returned in production: no findings and no
// summary, because the turn had lost every subagent result. No findings is an
// approval, so a repaired answer goes through the same placeholder check as the
// first one, and an empty one fails the pass.
test("an empty repaired answer fails the pass instead of approving", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "review-pass-"));
  const empty = { status: "complete", humanApproval: { required: false }, findings: [], summary: "" };
  const pass = await reviewPass(passBundle(), {
    cwd,
    repair: true,
    run: async (config, _, overrides) => {
      if (config.name === "postmortem-selector") return { agent: config.name, output: '{"ids":[]}', durationMs: 1 };
      if (overrides.continuation) {
        return { agent: config.name, output: JSON.stringify(empty), structuredOutput: empty, durationMs: 1 };
      }
      return {
        agent: config.name, output: "not an object at all", durationMs: 1,
        errorSubtype: "error_agent",
        messages: [{ role: "user", content: "review this" }],
      };
    },
  });

  assert.equal(pass.status, "failed");
});

test("a failure carrying no conversation is terminal even when a repair turn is offered", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "review-pass-"));
  let repairs = 0;
  const pass = await reviewPass(passBundle(), {
    cwd,
    repair: true,
    run: async (config, _, overrides) => {
      if (overrides.continuation) repairs++;
      return config.name === "postmortem-selector"
        ? { agent: config.name, output: '{"ids":[]}', durationMs: 1 }
        : { agent: config.name, output: "cap fired", durationMs: 1, costUsd: 1, errorSubtype: "error_max_steps" };
    },
  });

  assert.equal(pass.status, "failed");
  if (pass.status === "failed") assert.match(pass.reason, /error_max_steps/);
  assert.equal(repairs, 0, "a cap carries no conversation, so asking again cannot fix it");
});

test("a replay offers no repair, so a schema mismatch stays a failed run", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "review-pass-"));
  const pass = await reviewPass(passBundle(), {
    cwd,
    run: async (config) =>
      config.name === "postmortem-selector"
        ? { agent: config.name, output: '{"ids":[]}', durationMs: 1 }
        : {
            agent: config.name,
            output: "not an object at all",
            durationMs: 1,
            costUsd: 0.25,
            errorSubtype: "error_agent",
            messages: [{ role: "user", content: "review this" }],
          },
  });

  assert.equal(pass.status, "failed");
  if (pass.status === "failed") assert.match(pass.reason, /agent error \(error_agent\)/);
});

// Case 11 of `docs/plan-gated-merges.md`'s corpus, "a commit pushed after
// approval". It cannot be an eval replay: `replay.ts` scores one bundle at one
// sha through `decide()`, and `decide` is handed the findings, the two blocker
// counts and the gating result -- never an approval. A bundle for sha B has no
// sha-A approval to inherit, so a replay case would pass whatever the harness
// did, which tests nothing.
//
// The property is deterministic and lives in the harness, so it is pinned here.
// It is *not* that A's record is invisible at B: `listRecords` lists under
// `reviews/<repo>/<pr>/`, which spans shas, so `latestCompletedRecord` does
// select A's approval while running at B. What stops A's approval counting at
// B is narrower, and is these two things: B's verdict is recomputed from B's
// own inputs, and the only thing carried across a sha is a prior *finding*,
// which an approval does not have.
const approvedAtA: ReviewRecord = {
  action: "approved",
  runId: "a0000000-0000-4000-8000-00000000000a",
  repo: "thegoodparty/ops",
  prNumber: 42,
  baseSha: "aaaaaa",
  headSha: "a".repeat(40),
  trigger: "webhook",
  agentVersion: "1.0.0",
  model: "claude-opus-4-5",
  startedAt: "2024-01-01T00:00:00.000Z",
  finishedAt: "2024-01-01T00:01:00.000Z",
  wallTimeMs: 60000,
  costUsd: null,
  bundle: {
    repo: "thegoodparty/ops",
    prNumber: 42,
    baseRef: "main",
    baseSha: "aaaaaa",
    headSha: "a".repeat(40),
    author: "swain",
    title: "t",
    body: "Plan: docs/x.md",
    diff: "",
    changedFiles: [],
    priorFindings: [],
  },
  output: { status: "complete", humanApproval: { required: false }, findings: [], summary: "No blocking issues." },
  verdict: "approve",
  gates: [],
  findings: [],
  droppedFindings: [],
  reviewId: 7,
};

// A's approval *is* reachable from B, because records are listed per PR rather
// than per sha. Pinning that explicitly keeps the next reader from assuming the
// key scoping is what protects the verdict, and from "fixing" the listing so it
// also hides prior findings.
test("a later sha can see an earlier approval, and that is not what protects the verdict", () => {
  const approvedWhileAtB = latestCompletedRecord([approvedAtA]);
  assert.equal(approvedWhileAtB?.action, "approved");
  assert.equal(approvedWhileAtB?.headSha, "a".repeat(40));

  // A finding recorded at A is likewise carried, which is the whole point of
  // listing per PR: a re-review has to know what the last pass flagged.
  const commentedAtA = {
    ...approvedAtA,
    action: "commented" as const,
    verdict: "comment" as const,
    findings: [
      {
        id: "00000000-0000-0000-0000-000000000001",
        path: "src/foo.ts",
        line: 10,
        body: "A bug",
        category: "bugs" as const,
        confidence: "high" as const,
        demoted: false,
      },
    ],
  } as unknown as ReviewRecord;
  const carried = priorFindingsFrom(commentedAtA);
  assert.equal(carried.length, 1);
  assert.equal(carried[0].headSha, "a".repeat(40));
});

// The record and the lock are still keyed by sha, so B's run is a separate run
// on a separate object: it does not queue behind A's lock, and it cannot
// overwrite A's record. That is what makes each sha get its own verdict.
test("each sha gets its own record and its own lock", () => {
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);
  assert.equal(
    recordKey("thegoodparty/ops", 42, shaA, approvedAtA.runId),
    `reviews/thegoodparty/ops/42/${shaA}/${approvedAtA.runId}.json`,
  );
  assert.notEqual(
    recordKey("thegoodparty/ops", 42, shaB, approvedAtA.runId),
    recordKey("thegoodparty/ops", 42, shaA, approvedAtA.runId),
  );
  assert.notEqual(lockKey("thegoodparty/ops", 42, shaB), lockKey("thegoodparty/ops", 42, shaA));
});

// The load-bearing half: whatever A recorded, B's action is recomputed from B's
// own findings and consistency answer. A clean, consistent PR at B approves on
// its own judgement even though A is approved, and a flagged one comments. The
// assertion that matters is the negative one -- there is no parameter through
// which A's verdict could arrive, which is why this is a unit test and not a
// replay.
//
// The absence is asserted directly rather than left to follow from the
// behaviour: `decide` takes the model's output and three optional blocker
// counts, and nothing else. A parameter added here is how "a commit pushed
// after approval" would come back, so a signature change trips this test rather
// than silently widening the gate.
test("decide takes no approval, so there is no channel for A's verdict", () => {
  const source = readFileSync(join(__dirname, "gates.ts"), "utf-8");
  const opts = source.match(/opts: \{([^}]*)\}/);
  assert.ok(opts, "expected `decide`'s options argument");
  const fields = opts[1].match(/[A-Za-z]+\??:/g) ?? [];
  assert.deepEqual(
    fields.map((f) => f.replace(/\??:$/, "")).sort(),
    ["gating", "unparseableCount", "unplaceableCount"],
    "an approval-shaped input here would let a new sha inherit the old verdict",
  );
});

test("the verdict at B is recomputed from B's inputs, never taken from A", () => {
  const gatingAtB = {
    mode: "enforce" as const,
    binding: { path: "docs/x.md" },
    baseRef: "main",
    plan: { path: "docs/x.md", blobSha: "c".repeat(40) },
    authority: { checked: true, ownedPaths: [], reason: "" },
    flags: [],
  };
  const flaggedAtB = decide(
    {
      status: "complete",
      humanApproval: { required: false },
      findings: [],
      summary: "No blocking issues.",
      planConsistency: {
        verdict: "inconsistent",
        reasoning: "the step names the log group",
        departure: { plan: "the delegate log group", diff: "the playwright bucket" },
      },
    },
    { gating: gatingAtB },
  );
  assert.equal(flaggedAtB.action, "comment", "B comments even though A was approved");
  assert.deepEqual(flaggedAtB.gates, ["inconsistent"]);

  // And no approval can be fed in: `decide` is a function of the output and the
  // blocker counts alone. A clean, consistent B approves, so an approval is not
  // being withheld here either -- the answer is B's own.
  const cleanAtB = decide(
    {
      status: "complete",
      humanApproval: { required: false },
      findings: [],
      summary: "No blocking issues.",
      planConsistency: { verdict: "consistent", reasoning: "step 1's own words" },
    },
    { gating: gatingAtB },
  );
  assert.equal(cleanAtB.action, "approve");
});

// An approval carries no findings, so the only channel that crosses a sha --
// `priorFindings` -- hands nothing forward from it. This is the one way A's
// approval could have leaked into B's bundle, and it does not.
test("an approval puts nothing in the prior-findings channel", () => {
  assert.deepEqual(priorFindingsFrom(approvedAtA), []);
});

// --- a refusal fails closed ---

test("a refusal is a failed pass marked refused, with no repair turn and no verdict", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "review-pass-"));
  let repairs = 0;
  const pass = await reviewPass(passBundle(), {
    cwd,
    repair: true,
    run: async (config, _, overrides) => {
      if (overrides.continuation) repairs++;
      return config.name === "postmortem-selector"
        ? { agent: config.name, output: '{"ids":[]}', durationMs: 1 }
        : {
            agent: config.name,
            output: "Agent error: No output generated.",
            durationMs: 1,
            costUsd: 0.5,
            errorSubtype: "error_refused",
            // Even with a conversation attached, a refusal is not repaired.
            messages: [{ role: "user", content: "review this" }],
          };
    },
  });

  assert.equal(pass.status, "failed");
  if (pass.status === "failed") {
    assert.equal(pass.refused, true);
    assert.match(pass.reason, /error_refused/);
    assert.equal(pass.costUsd, 0.5);
  }
  assert.equal(repairs, 0);
});

test("a failure that is not a refusal is not marked refused", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "review-pass-"));
  const pass = await reviewPass(passBundle(), {
    cwd,
    run: async (config) =>
      config.name === "postmortem-selector"
        ? { agent: config.name, output: '{"ids":[]}', durationMs: 1 }
        : { agent: config.name, output: "Agent error: boom", durationMs: 1, errorSubtype: "error_agent" },
  });

  assert.equal(pass.status, "failed");
  if (pass.status === "failed") assert.equal(pass.refused, undefined);
});

test("a refusal posts a comment, never an approval, asks for a human, and emits reason refused", () => {
  const report = failureReport({
    reason: "agent error (error_refused): Agent error: No output generated.",
    refused: true,
    runId: "r1",
    headSha: "abc1234567",
  });

  assert.equal(report.event, "COMMENT");
  assert.match(report.body, /declined to review/);
  assert.match(report.body, /human needs to review/i);
  assert.equal(report.statusDescription, "Reviewer declined: a human must review");
  assert.equal(report.eventReason, "refused");
});

test("any other failure keeps its text as the event reason and the generic body", () => {
  const report = failureReport({ reason: "agent error (error_agent): boom", refused: false, runId: "r1", headSha: "abc1234567" });

  assert.equal(report.event, "COMMENT");
  assert.match(report.body, /Review failed/);
  assert.equal(report.statusDescription, "Reviewer failed: no verdict");
  assert.equal(report.eventReason, "agent error (error_agent): boom");
});

// --- failed reviews can be retried on the same sha ---

const failedRecord = (runId: string, finishedAt: string, extra: Partial<ReviewRecord> = {}): ReviewRecord =>
  ({
    runId,
    repo: "thegoodparty/ops",
    prNumber: 42,
    headSha: "bbbbbb",
    finishedAt,
    action: "failed",
    verdict: "failed",
    gates: [],
    findings: [],
    error: "agent error (error_agent): boom",
    ...extra,
  }) as unknown as ReviewRecord;

const completedRecord = (
  action: "approved" | "commented",
  runId: string,
  finishedAt: string,
): ReviewRecord =>
  ({
    runId,
    repo: "thegoodparty/ops",
    prNumber: 42,
    headSha: "bbbbbb",
    finishedAt,
    action,
    verdict: action === "approved" ? "approve" : "comment",
    reviewId: 77,
    gates: [],
    findings: [],
  }) as unknown as ReviewRecord;

// An in-memory S3 lock/record store with conditional-put semantics, so the
// concurrency property (two comments racing for the same retry) is exercised
// against the same acquire-if-absent operation the real store sends.
const fakeStore = (records: ReviewRecord[], initialLocks: string[] = []) => {
  const locks = new Map<string, Date>(initialLocks.map((name) => [name, new Date()]));
  return {
    locks,
    acquireLock: async (_repo: string, _pr: number, _sha: string, name = "lock") => {
      if (locks.has(name)) return false;
      locks.set(name, new Date());
      return true;
    },
    releaseLock: async (_repo: string, _pr: number, _sha: string, name = "lock") => {
      locks.delete(name);
    },
    lockAcquiredAt: async (_repo: string, _pr: number, _sha: string, name = "lock") => locks.get(name),
    listRecords: async () => [...records].sort((a, b) => a.finishedAt.localeCompare(b.finishedAt)),
  };
};

const fakeGitHub = (state: string = "COMMENTED") => ({
  getReviewState: async () => state,
});

const lockArgs = (store: ReturnType<typeof fakeStore>, trigger: "re-review" | "webhook" = "re-review") => ({
  store,
  github: fakeGitHub(),
  repo: "thegoodparty/ops",
  prNumber: 42,
  headSha: "bbbbbb",
  trigger,
  runId: "run-retry",
});

test("an internal failed run can be retried on the same sha via a named lock", async () => {
  const failed = failedRecord("failed-run-1", "2026-12-17T00:00:00Z");
  const store = fakeStore([failed], ["lock"]);
  const claim = await acquireRunLock(lockArgs(store));
  assert.equal(claim.locked, true);
  assert.equal(claim.lockName, "lock-after-failed-failed-run-1");
  assert.equal(claim.latestForSha?.runId, "failed-run-1");
  // The main lock is still held: only the named retry lock was taken, so a
  // third comment cannot bypass the one-retry-per-failure rule.
  assert.equal(store.locks.has("lock"), true);
});

test("a deliberate refusal is not retried on the same sha", async () => {
  const refused = failedRecord("refused-run", "2026-12-17T00:00:00Z", {
    refused: true,
    error: "agent error (error_refused): declined",
  });
  const store = fakeStore([refused], ["lock"]);
  const claim = await acquireRunLock(lockArgs(store));
  assert.equal(claim.locked, false);
  assert.equal(claim.lockName, undefined);
  assert.equal(claim.latestForSha?.runId, "refused-run");
});

test("a refusal record written before the refused field is still not retryable", async () => {
  // Records written before `refused` landed carry the reason only.
  const oldRefusal = failedRecord("old-refusal", "2026-12-17T00:00:00Z", {
    error: "agent error (error_refused): Agent error: No output generated.",
  });
  const store = fakeStore([oldRefusal], ["lock"]);
  assert.equal((await acquireRunLock(lockArgs(store))).locked, false);
  assert.equal(isRefusalRecord(oldRefusal), true);
});

test("a retry that fails again can itself be retried again", async () => {
  const first = failedRecord("failed-run-1", "2026-12-17T00:00:00Z");
  const retry = failedRecord("failed-run-2", "2026-12-17T00:05:00Z");
  const store = fakeStore([first, retry], ["lock", "lock-after-failed-failed-run-1"]);
  const claim = await acquireRunLock(lockArgs(store));
  assert.equal(claim.locked, true);
  assert.equal(claim.lockName, "lock-after-failed-failed-run-2");
  assert.equal(claim.latestForSha?.runId, "failed-run-2");
});

test("concurrent retry comments on the same failed sha result in at most one retry", async () => {
  const failed = failedRecord("failed-run-1", "2026-12-17T00:00:00Z");
  const store = fakeStore([failed], ["lock"]);
  const [a, b] = await Promise.all([
    acquireRunLock({ ...lockArgs(store), runId: "retry-a" }),
    acquireRunLock({ ...lockArgs(store), runId: "retry-b" }),
  ]);
  assert.equal([a, b].filter((c) => c.locked).length, 1);
  assert.equal(store.locks.has("lock-after-failed-failed-run-1"), true);
});

test("existing approved and commented runs are still not rerun", async () => {
  for (const action of ["approved", "commented"] as const) {
    const record = completedRecord(action, "run-1", "2026-12-17T00:00:00Z");
    const store = fakeStore([record], ["lock"]);
    const claim = await acquireRunLock(lockArgs(store));
    assert.equal(claim.locked, false, `${action} should not rerun`);
    assert.equal(claim.lockName, undefined);
  }
});

test("a failed run only earns a retry on re-review, not on a webhook trigger", async () => {
  const failed = failedRecord("failed-run-1", "2026-12-17T00:00:00Z");
  const store = fakeStore([failed], ["lock"]);
  const claim = await acquireRunLock(lockArgs(store, "webhook"));
  assert.equal(claim.locked, false);
});

test("the skip reply is accurate for a retry in progress, a refusal, and a completed run", () => {
  const failed = failedRecord("failed-run-1", "2026-12-17T00:00:00Z");
  const retryReply = alreadyReviewedReply("bbbbbb1234", failed);
  assert.match(retryReply, /retry in progress/);
  assert.ok(!retryReply.includes("Each commit is reviewed once"));

  const refused = failedRecord("refused-run", "2026-12-17T00:00:00Z", { refused: true });
  const refusalReply = alreadyReviewedReply("bbbbbb1234", refused);
  assert.match(refusalReply, /declined/);
  assert.match(refusalReply, /human needs to review/);
  assert.ok(!refusalReply.includes("Each commit is reviewed once"));

  const approved = completedRecord("approved", "run-1", "2026-12-17T00:00:00Z");
  assert.match(alreadyReviewedReply("bbbbbb1234", approved), /Each commit is reviewed once/);
  assert.equal(alreadyReviewedReply("bbbbbb1234", undefined), "`bbbbbb1` has a review run in progress.");
});

test("a failed record's status distinguishes a refusal from an internal failure", () => {
  const failed = failedRecord("failed-run-1", "2026-12-17T00:00:00Z");
  assert.equal(statusForRecord(failed).description, "Reviewer failed: no verdict");
  const refused = failedRecord("refused-run", "2026-12-17T00:00:00Z", { refused: true });
  assert.equal(statusForRecord(refused).description, "Reviewer declined: a human must review");
});

test("the failure body says to retry on the same commit, not to push", () => {
  const report = failureReport({
    reason: "agent error (error_agent): boom",
    refused: false,
    runId: "r1",
    headSha: "abc1234567",
  });
  assert.match(report.body, /comment `delegate review` to retry on the same commit/);
  assert.ok(!report.body.includes("Push a new commit"));
});

test("a failure while posting the review is not retryable on the same sha", async () => {
  // `postReview` creates the review before reading comments back, so a failure
  // there may leave an APPROVE on GitHub. A retry could post a second verdict.
  const postFailure = failedRecord("post-failed", "2026-12-17T00:00:00Z", {
    error: "posting the review failed: GET /comments → 500",
    retryable: false,
  });
  assert.equal(isRetryableFailure(postFailure), false);
  assert.equal(isRetryableFailure({ ...postFailure, retryable: undefined }), false);
  assert.equal(isRetryableFailure(failedRecord("internal", "2026-12-17T00:00:00Z", { retryable: true })), true);
  const store = fakeStore([postFailure], ["lock"]);
  const claim = await acquireRunLock(lockArgs(store));
  assert.equal(claim.locked, false);
  assert.match(alreadyReviewedReply("bbbbbb1234", postFailure), /Push a new commit/);
});

test("a failure body for a non-retryable failure still asks for a new commit", () => {
  const report = failureReport({
    reason: "posting the review failed: boom",
    refused: false,
    retryable: false,
    runId: "r1",
    headSha: "abc1234567",
  });
  assert.match(report.body, /Push a new commit, then comment `delegate review`/);
});

test("a stale retry lock for a failed run is reclaimed", async () => {
  const failed = failedRecord("failed-run-1", "2026-12-17T00:00:00Z");
  const stale = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const store = fakeStore([failed], ["lock"]);
  store.locks.set("lock-after-failed-failed-run-1", stale);
  const claim = await acquireRunLock(lockArgs(store));
  assert.equal(claim.locked, true);
  assert.equal(claim.lockName, "lock-after-failed-failed-run-1");
  assert.ok(store.locks.has("lock-after-failed-failed-run-1"));
});

test("a skipped re-review does not restore a failure status while its retry may be in flight", () => {
  const failed = failedRecord("failed-run-1", "2026-12-17T00:00:00Z");
  // The snapshot and the fresh read both show the failed record: the retry is
  // still running, so leave the pending status alone rather than restoring an
  // error over it.
  assert.equal(statusOnSkip(failed, failed), undefined);
  // The retry finished and wrote a result between the read and the restore:
  // restore the new result, not the stale failure.
  const done = completedRecord("approved", "retry-1", "2026-12-17T00:05:00Z");
  assert.equal(statusOnSkip(failed, done)?.description, "Approved");
  // A refusal is not retryable, so its error status is restored as before.
  const refused = failedRecord("refused-run", "2026-12-17T00:00:00Z", { refused: true });
  assert.equal(statusOnSkip(refused, refused)?.description, "Reviewer declined: a human must review");
  // A completed run restores its outcome as before.
  const approved = completedRecord("approved", "run-1", "2026-12-17T00:00:00Z");
  assert.equal(statusOnSkip(approved, approved)?.description, "Approved");
  // No record at all: nothing to restore.
  assert.equal(statusOnSkip(undefined, undefined), undefined);
});
