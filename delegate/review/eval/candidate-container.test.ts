import { test } from "node:test";
import assert from "node:assert/strict";
import { candidateCommand, candidateDockerArgs } from "./candidate-container";
import type { CandidateRun } from "./candidate-container";

const run: CandidateRun = {
  image: "delegate-eval-candidate:local",
  prSrc: "/runner/_temp/pr-src",
  cases: "/runner/_temp/cases",
  out: "/runner/_work/ops/ops/eval-expected",
  variant: "pr-abc1234",
  runs: 3,
  concurrency: 5,
  uid: 1001,
  gid: 1001,
};

const args = candidateDockerArgs(run);
const valueOf = (flag: string): string[] =>
  args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));

const volumes = (): string[] => valueOf("--volume");

test("the candidate container writes to exactly one host path and reads two", () => {
  const mounts = volumes();
  assert.deepEqual(
    mounts.map((m) => m.split(":").slice(1).join(":")).sort(),
    ["/cases:ro", "/out:rw", "/src:ro"].sort(),
  );
  assert.ok(mounts.includes(`${run.prSrc}:/src:ro`));
  assert.ok(mounts.includes(`${run.cases}:/cases:ro`));
  assert.ok(mounts.includes(`${run.out}:/out:rw`));
  // The one writable mount is the results directory; nothing else is mounted
  // writable, so main's checkout, the baseline and the scorer stay off the
  // container regardless of what its code asks for.
  assert.equal(mounts.filter((m) => m.endsWith(":rw")).length, 1);
});

test("the candidate container is not handed the runner's credentials", () => {
  // By name, so the values come from the docker client's environment: they are
  // the candidate's clone token and model key and nothing else.
  assert.deepEqual(valueOf("--env").sort(), ["ANTHROPIC_API_KEY", "GH_TOKEN"]);
  // A docker socket would be the runner's authority over the host.
  assert.ok(!volumes().some((m) => m.includes("docker.sock")), volumes().join(" "));
  // The host network namespace would reach the runner's own AWS endpoint
  // address (169.254.170.2) and its metadata service.
  assert.deepEqual(valueOf("--network"), ["bridge"]);
  assert.ok(!args.includes("--privileged"));
  assert.ok(!args.includes("--pid=host"));
});

test("the candidate container drops what it does not need", () => {
  assert.deepEqual(valueOf("--cap-drop"), ["ALL"]);
  assert.deepEqual(valueOf("--security-opt"), ["no-new-privileges"]);
  // The runner's own uid and gid, so results are the runner's and no chown
  // follows, and so npm cannot write outside the mounts through a matching
  // account.
  assert.deepEqual(valueOf("--user"), ["1001:1001"]);
  assert.ok(valueOf("--pids-limit").length === 1);
  assert.ok(valueOf("--memory").length === 1);
  assert.ok(valueOf("--cpus").length === 1);
  // The replays spawn a Node child each; init reaps them.
  assert.ok(args.includes("--init"));
});

// `gh` reads GH_TOKEN from the environment and hands it to git as a credential
// helper; without it the clone of a private target repo is anonymous.
test("the container installs the PR's own deps and then replays from a mirror", () => {
  const command = candidateCommand(run);
  assert.match(command, /^set -euo pipefail$/m);
  assert.match(command, /cp -a \/src\/\. \/work\/app\//);
  assert.match(command, /npm ci /);
  assert.match(command, /gh auth setup-git/);
  assert.match(command, /--manifest \/cases\/manifest\.json/);
  assert.match(command, /--out \/out/);
  // The clone token expires after an hour, and the candidate's suite runs
  // longer, so every checkout is fetched up front, inside the container.
  assert.match(command, /--mirror-dir \/work\/mirrors/);
  // Container paths only: a host path in the command would be a path the
  // candidate's code can name.
  assert.ok(!command.includes(run.prSrc), command);
  assert.ok(!command.includes(run.out), command);
  assert.ok(!command.includes(run.cases), command);
});

// The label comes from a sha, but the quoting is what makes that true rather
// than trusted: a single quote closes the word, is escaped, and the word
// reopens, so the whole label stays one argument to `--variant`.
test("a variant label cannot break out of the replay command", () => {
  const command = candidateCommand({ ...run, variant: "pr-1'; touch /out/pwned; echo '" });
  assert.ok(command.includes(`--variant 'pr-1'\\''; touch /out/pwned; echo '\\''' --out`), command);
});
