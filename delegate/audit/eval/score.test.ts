import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadCorpus, score, scoreFiles } from "./score";
import type { FindingsInput } from "./score";

const write = (dir: string, group: string, id: string, expected: object) => {
  mkdirSync(join(dir, group, id), { recursive: true });
  writeFileSync(join(dir, group, id, "expected.json"), JSON.stringify(expected));
};

const makeCorpus = () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-score-"));
  write(dir, "cases", "b1", { id: "b1", kind: "bug", cwe: "CWE-89", path: "src/a.ts", line: 100, description: "sqli" });
  write(dir, "cases", "b2", { id: "b2", kind: "bug", path: "src/b.ts", line: 40, description: "authz", logic: true });
  write(dir, "cases", "x1", {
    id: "x1",
    kind: "cross-file",
    path: "src/c.ts",
    line: 10,
    paths: [{ path: "src/d.ts", line: 200 }],
    description: "missing check",
  });
  write(dir, "controls", "c1", { id: "c1", kind: "control", path: "src/e.ts", line: 5, description: "safe" });
  write(dir, "controls", "c2", { id: "c2", kind: "control", path: "src/f.ts", line: 60, description: "safe" });
  return dir;
};

const f = (path: string, line: number, endLine?: number) => ({ path, line, endLine, title: "t" });
const input = (findings: FindingsInput["findings"]): FindingsInput => ({ tool: "t", findings });

test("perfect findings give recall 1 and no false positives", () => {
  const r = score(loadCorpus(makeCorpus()), input([f("./src/a.ts", 103), f("src/b.ts", 38, 41), f("src/c.ts", 10)]));
  assert.deepEqual(r.corpus, { cases: 3, controls: 2 });
  assert.equal(r.recall, 1);
  assert.equal(r.logicRecall, 1);
  assert.equal(r.falsePositives, 0);
  assert.equal(r.fpPer10Findings, 0);
  assert.equal(r.unknown, 0);
});

test("empty findings give recall 0", () => {
  const r = score(loadCorpus(makeCorpus()), input([]));
  assert.equal(r.recall, 0);
  assert.equal(r.logicRecall, 0);
  assert.equal(r.fpPer10Findings, 0);
  assert.deepEqual(r.perCase.map((c) => c.hit), [false, false, false]);
});

test("a finding on a control is a false positive", () => {
  const r = score(loadCorpus(makeCorpus()), input([f("src/a.ts", 100), f("src/e.ts", 7)]));
  assert.equal(r.falsePositives, 1);
  assert.equal(r.fpPer10Findings, 5);
  assert.equal(r.recall, 1 / 3);
  assert.equal(r.logicRecall, 0);
});

test("a finding 50 lines away is unknown, not a hit or a false positive", () => {
  const r = score(loadCorpus(makeCorpus()), input([f("src/a.ts", 150)]));
  assert.equal(r.recall, 0);
  assert.equal(r.unknown, 1);
  assert.equal(r.falsePositives, 0);
});

test("the window flag widens the match", () => {
  const corpus = loadCorpus(makeCorpus());
  assert.equal(score(corpus, input([f("src/a.ts", 115)])).recall, 0);
  assert.equal(score(corpus, input([f("src/a.ts", 115)]), 15).recall, 1 / 3);
});

test("a cross-file case is hit through its second location", () => {
  const r = score(loadCorpus(makeCorpus()), input([f("src/d.ts", 205)]));
  assert.deepEqual(r.perCase.find((c) => c.id === "x1"), { id: "x1", kind: "cross-file", hit: true });
  assert.equal(r.recall, 1 / 3);
});

test("duplicate findings on one case count it once", () => {
  const r = score(loadCorpus(makeCorpus()), input([f("src/a.ts", 100), f("src/a.ts", 101)]));
  assert.equal(r.recall, 1 / 3);
  assert.equal(r.unknown, 0);
});

test("scoreFiles writes the result file with cost, time and refusals", () => {
  const dir = makeCorpus();
  const findings = join(dir, "findings.json");
  const out = join(dir, "out.json");
  writeFileSync(findings, JSON.stringify({ tool: "vendor", costUsd: 1.5, wallTimeMs: 900, refusals: 2, findings: [f("src/a.ts", 100)] }));
  scoreFiles({ corpus: dir, findings, out });
  const written = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(written.tool, "vendor");
  assert.equal(written.costUsd, 1.5);
  assert.equal(written.wallTimeMs, 900);
  assert.equal(written.refusals, 2);
  assert.equal(written.window, 10);
});

test("the CLI writes --out and requires it", () => {
  const dir = makeCorpus();
  const findings = join(dir, "findings.json");
  const out = join(dir, "cli-out.json");
  writeFileSync(findings, JSON.stringify(input([f("src/b.ts", 40)])));
  execFileSync("npx", ["tsx", join(__dirname, "score.ts"), "--corpus", dir, "--findings", findings, "--out", out], { stdio: "pipe" });
  assert.equal(JSON.parse(readFileSync(out, "utf8")).logicRecall, 1);
  assert.throws(() => execFileSync("npx", ["tsx", join(__dirname, "score.ts"), "--corpus", dir, "--findings", findings], { stdio: "pipe" }));
});
