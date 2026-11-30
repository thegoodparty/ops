import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runReplaySuite } from "./suite";

// The spawned child, launched from under the runner that replays the suites.
//
// `spawn.test.ts` runs under `tsx --test`, whose argv names the TypeScript loader,
// so a child that inherited nothing but that argv still worked. A Vitest worker is
// forked with the runner's own flags instead, so the same code launched a bare
// `node main.ts` and every replay in a trial came back as `agent process exited
// (code 1) without an answer: Warning: Failed to load the ES module ...`. The
// suite is started through `runReplaySuite`, exactly as `expect.ts` and `cli.ts`
// do, because a Vitest worker is the only place that launch is reproducible.
//
// No credential is involved: a child that never loads cannot reach the provider,
// and a child that loads reports the missing key as a `ChildResult`. That
// difference is the assertion.

const SPAWN = join(__dirname, "..", "..", "framework", "child", "spawn");
const SUITE = join(__dirname, "suite");

const fixture = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { spawnChild } from ${JSON.stringify(SPAWN)};
import { readReplayRun } from ${JSON.stringify(SUITE)};

const { out } = readReplayRun();

test("the child launches from a runner that passes it no TypeScript loader", async () => {
  // Enough to start node, and no provider key: the answer here is the missing-key
  // failure, never a model call.
  const result = await spawnChild(
    {
      model: "claude-opus-5-5",
      systemPrompt: "You are a test agent.",
      messages: [{ role: "user", content: "hi" }],
      root: out,
      allowedTools: ["Read"],
      guards: [{ kind: "paths", root: out }],
      maxSteps: 2,
    },
    { env: { PATH: process.env.PATH, HOME: process.env.HOME }, timeoutMs: 120000 },
  );
  writeFileSync(join(out, "launch.json"), JSON.stringify({ parentExecArgv: process.execArgv, result }, null, 2));
});
`;

const LOAD_FAILURES =
  /Failed to load the ES module|Cannot find module|ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_FILE_EXTENSION/;

test("the child loads when the runner passes it no TypeScript loader", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "child-launch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "out");
  mkdirSync(out);
  const file = join(dir, "probe.eval.ts");
  writeFileSync(file, fixture);

  await runReplaySuite(file, { out, workDir: dir, replays: 1 }, 1);

  const observed = JSON.parse(readFileSync(join(out, "launch.json"), "utf-8")) as {
    parentExecArgv: string[];
    result: { ok: boolean; errorName?: string; error?: string };
  };

  // A load failure is the regression, and it is the one thing that must never be
  // reported as a run result. Named first so a failure reads as the answer.
  assert.doesNotMatch(
    observed.result.error ?? "",
    LOAD_FAILURES,
    `the child did not load (parent argv ${JSON.stringify(observed.parentExecArgv)})`,
  );
  assert.equal(
    observed.result.errorName,
    "AI_LoadAPIKeyError",
    `the child never reached the provider: ${observed.result.error}`,
  );
  assert.equal(observed.result.ok, false);
});
