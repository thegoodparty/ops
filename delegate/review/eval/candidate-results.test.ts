import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inspectResults } from "./candidate-results";

const tree = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), "candidate-results-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return dir;
};

const IDS = ["a-case", "b-case"];
const VARIANT = "pr-abc1234";
const record = (caseId: string, variant = VARIANT) => JSON.stringify({ caseId, variant, output: null });

test("results under case directories the manifest names are accepted", () => {
  const out = tree({
    "a-case/run-1.json": record("a-case"),
    "a-case/run-2.json": record("a-case"),
    "b-case/run-1.json": record("b-case"),
  });
  const found = inspectResults(out, IDS, VARIANT);
  assert.deepEqual(found.rejected, []);
  assert.equal(found.results, 3);
  assert.deepEqual(found.cases.sort((x, y) => x.id.localeCompare(y.id)), [
    { id: "a-case", results: 2 },
    { id: "b-case", results: 1 },
  ]);
});

// The gate reads `{ caseId, variant }` to know which run a file is, so a file
// that does not say it is this case's, on this variant, is refused rather than
// scored.
test("a result that does not name its own case or variant is refused", () => {
  const copiedIn = tree({
    "a-case/run-1.json": record("b-case"),
    "a-case/run-2.json": record("a-case", "main-deadbee"),
    "a-case/run-3.json": "not json",
    "a-case/run-4.json": "[]",
    "b-case/run-1.json": record("b-case"),
  });
  const found = inspectResults(copiedIn, IDS, VARIANT);
  assert.equal(found.results, 1);
  assert.equal(found.rejected.length, 4);
  assert.match(found.rejected[0], /a-case\/run-1\.json: caseId is "b-case"/);
  assert.match(found.rejected[1], /a-case\/run-2\.json: variant is "main-deadbee"/);
});

// The gate reads `<out>/<case>/run-<n>.json` and nothing else, so anything
// here that is not that is a claim about the candidate's own tree, and a false
// one.
test("a case directory the manifest does not name is refused", () => {
  const out = tree({ "a-case/run-1.json": record("a-case"), "main-baseline/run-1.json": "{}" });
  const found = inspectResults(out, IDS);
  assert.equal(found.results, 1);
  assert.deepEqual(found.rejected, ["main-baseline: not a case the manifest names"]);
});

test("an unexpected file in a case directory is refused", () => {
  const out = tree({ "a-case/run-1.json": record("a-case"), "a-case/report.json": "{}", "a-case/run-1.ts": "" });
  const found = inspectResults(out, IDS);
  assert.equal(found.results, 1);
  assert.deepEqual(found.rejected, ["a-case/report.json: not a result", "a-case/run-1.ts: not a result"]);
});

// Following a symlink would let a candidate point the gate at a file it did
// not write; producing the file is the thing being measured.
test("a symlinked result, directory or file, is refused", () => {
  const out = tree({ "a-case/run-1.json": record("a-case") });
  symlinkSync("/etc/passwd", join(out, "a-case/run-2.json"));
  symlinkSync(join(out, "a-case"), join(out, "b-case"));
  const found = inspectResults(out, IDS);
  assert.equal(found.results, 1);
  assert.deepEqual(found.rejected.sort(), ["a-case/run-2.json: not a regular file", "b-case: not a directory"]);
});

test("a subdirectory where a result file belongs is refused, not counted", () => {
  const out = tree({ "a-case/run-1.json/ignored": "{}" });
  const found = inspectResults(out, IDS);
  assert.equal(found.results, 0);
  assert.deepEqual(found.rejected, ["a-case/run-1.json: not a regular file"]);
});

// A replay never calls the block judge, so a judge file in the candidate's tree
// was written by the candidate's own code. Its cache key is a hash of findings
// the candidate wrote too, so a matching one would pass a block case that
// failed; it is refused rather than read.
test("a judge file the candidate wrote is refused", () => {
  const out = tree({ "a-case/run-1.json": record("a-case"), "a-case/run-1.judge.json": '{"key":"x","match":true}' });
  const found = inspectResults(out, IDS, VARIANT);
  assert.equal(found.results, 1);
  assert.equal(found.rejected.length, 1);
  assert.match(found.rejected[0], /a replay does not judge/);
});

// A container that died before writing anything is reported as such, rather
// than as a tree full of bad entries.
test("a missing output directory is a rejection, not a throw", () => {
  const found = inspectResults(join(tmpdir(), "candidate-results-does-not-exist"), IDS);
  assert.deepEqual(found.rejected, ["."]);
  assert.equal(found.results, 0);
});
