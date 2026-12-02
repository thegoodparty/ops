import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

// The candidate's side of `delegate eval`, in a container on the runner.
//
// The PR head's install and replays are the only code in the workflow that a
// PR author controls, and the report that grades them is produced from the
// results they write. So the code runs in a container that holds exactly what a
// replay needs — a read-only clone token, a model key, the PR's own tree to
// copy, and the case bundles — and nothing else: no AWS or OIDC credentials, no
// workflow token, no docker socket, no main checkout, no baseline and no
// scorer, and no host network.
//
// One job, one runner, two sides in order: the candidate here, then main's own
// replay on the host after this exits. A single trusted Vitest scheduler over
// both variants is *not* what this buys, and cannot be: the suite file and the
// replay engine are part of the code under test, so the candidate's runs are
// scheduled by the candidate's own `expect.ts` inside the container. Moving
// that under a trusted scheduler means driving candidate agent code through a
// protocol boundary, which is a platform, not a fix. What is kept is one job
// instead of two, and a boundary that did not exist before.

export interface CandidateRun {
  image: string;
  /** The PR head's checkout on the host; mounted read-only at /src. */
  prSrc: string;
  /** The case snapshot taken from main's checkout; mounted read-only at /cases. */
  cases: string;
  /** Where results land. The only writable host path the container has. */
  out: string;
  variant: string;
  runs: number;
  concurrency: number;
  uid?: number;
  gid?: number;
}

// Every path the container is told is a container path. A host path in an
// argument would be a path the candidate's code can name.
export const SRC = "/src";
export const CASES = "/cases";
export const OUT = "/out";
const WORK = "/work";

const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

const replayArgs = (run: CandidateRun): string =>
  [
    "./node_modules/.bin/tsx delegate/review/eval/expect.ts",
    "--mode replay",
    `--manifest ${CASES}/manifest.json`,
    `--runs ${run.runs}`,
    `--concurrency ${run.concurrency}`,
    `--variant ${quote(run.variant)}`,
    `--out ${OUT}`,
    `--work-dir ${WORK}/scratch`,
    // Inside the container, for the reason main's replay gets one: the App
    // token expires after an hour and the mirror is fetched once, before the
    // first case, so no case reaches GitHub after it.
    `--mirror-dir ${WORK}/mirrors`,
  ].join(" ");

// The PR's tree is mounted read-only, so the install cannot run in place: it
// is copied into the container's own writable layer first. Everything but the
// results directory is thrown away with the container.
export const candidateCommand = (run: CandidateRun): string =>
  [
    "set -euo pipefail",
    `export HOME=${WORK}/home`,
    `export npm_config_cache=${WORK}/.npm`,
    `export GH_CONFIG_DIR=${WORK}/.config/gh`,
    `mkdir -p "$HOME" "$GH_CONFIG_DIR" ${WORK}/app`,
    `cp -a ${SRC}/. ${WORK}/app/`,
    `cd ${WORK}/app`,
    // The PR's own dependency install, lifecycle scripts included, which is
    // exactly why none of this runs on the host.
    "npm ci --no-audit --no-fund",
    // `gh repo clone` hands the clone to git, which needs the token as a
    // credential helper for the private repos under review.
    "gh auth setup-git",
    replayArgs(run),
  ].join("\n");

export const candidateDockerArgs = (run: CandidateRun): string[] => {
  const uid = run.uid ?? process.getuid?.() ?? 1000;
  const gid = run.gid ?? process.getgid?.() ?? 1000;
  return [
    "run",
    "--rm",
    // The replays spawn a Node child each; init reaps them.
    "--init",
    // The runner's own uid and gid, so the results it writes are the runner's
    // to read and upload and nothing needs a chown afterwards.
    "--user",
    `${uid}:${gid}`,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    // A default bridge of its own: not the host's network namespace.
    "--network",
    "bridge",
    "--pids-limit",
    "2048",
    // A cap, not a reservation: the runner's other work (main's replay) does
    // not run while this does, so it may use most of the box, but a fork bomb
    // or a runaway agent is bounded by something other than the runner.
    "--memory",
    "5g",
    "--memory-swap",
    "5g",
    "--cpus",
    "3",
    // By name, so the values come from the docker client's environment and
    // never appear in the argv docker logs.
    "--env",
    "GH_TOKEN",
    "--env",
    "ANTHROPIC_API_KEY",
    "--volume",
    `${resolve(run.prSrc)}:${SRC}:ro`,
    "--volume",
    `${resolve(run.cases)}:${CASES}:ro`,
    "--volume",
    `${resolve(run.out)}:${OUT}:rw`,
    "--entrypoint",
    "bash",
    run.image,
    "-lc",
    candidateCommand(run),
  ];
};

const parseFlags = (args: string[]): Record<string, string> => {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i]?.startsWith("--") || args[i + 1] === undefined) {
      throw new Error(`bad argument: ${args[i]}`);
    }
    flags[args[i].slice(2)] = args[i + 1];
  }
  return flags;
};

const main = (): void => {
  const flags = parseFlags(process.argv.slice(2));
  for (const key of ["pr-src", "cases", "out", "variant", "runs", "concurrency"]) {
    if (flags[key] === undefined) throw new Error(`--${key} is required`);
  }
  // Fail here rather than run a container that silently has no clone token or
  // no model key and fails every case.
  for (const key of ["GH_TOKEN", "ANTHROPIC_API_KEY"]) {
    if (!process.env[key]) throw new Error(`${key} is not set`);
  }
  const run: CandidateRun = {
    image: flags.image ?? "delegate-eval-candidate:local",
    prSrc: flags["pr-src"],
    cases: flags.cases,
    out: flags.out,
    variant: flags.variant,
    runs: Number(flags.runs),
    concurrency: Number(flags.concurrency),
  };
  if (!Number.isSafeInteger(run.runs) || run.runs < 1) throw new Error("--runs must be a positive integer");
  if (!Number.isSafeInteger(run.concurrency) || run.concurrency < 1) {
    throw new Error("--concurrency must be a positive integer");
  }
  const args = candidateDockerArgs(run);
  // The argv is printed because it is the whole boundary and it holds no
  // secret: the two environment variables are named, never passed by value.
  console.error(`docker ${args.map((a) => (a.includes("\n") ? "<command>" : quote(a))).join(" ")}`);
  execFileSync("docker", args, { stdio: "inherit" });
};

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
