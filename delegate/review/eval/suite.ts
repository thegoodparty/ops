// The launcher: how a suite file is started under Vitest, and what it is told.
//
// A suite file is plain Vitest. It reads its run configuration from here, decides
// which cases are already answered, and registers one `test.concurrent` per
// remaining (case, run); Vitest schedules them and `--concurrency` caps the pool.
// Nothing here registers tests on a suite's behalf, so there is no second way to
// declare one.

export interface ReplayRun {
  out: string;
  workDir: string;
  replays: number;
  force?: boolean;
  variant?: string;
  case?: string;
  split?: string;
  manifest?: string;
  casesDir?: string;
  mirrorDir?: string;
  planOnly?: boolean;
}

const RUN_ENV = "DELEGATE_EVAL_RUN";

export const readReplayRun = (): ReplayRun => {
  const raw = process.env[RUN_ENV];
  if (!raw) throw new Error("Run replay suites through review:expect or review:eval replay");
  return JSON.parse(raw) as ReplayRun;
};

export const runReplaySuite = async (file: string, run: ReplayRun, concurrency: number): Promise<void> => {
  // A suite registers one test per (case, run), so either of these at zero would
  // register nothing and read as a pass.
  if (!Number.isInteger(run.replays) || run.replays < 1) {
    throw new Error(`--replays must be a positive integer, got ${run.replays}`);
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(`--concurrency must be a positive integer, got ${concurrency}`);
  }
  const { startVitest } = await import("vitest/node");
  const previous = process.env[RUN_ENV];
  process.env[RUN_ENV] = JSON.stringify(run);
  try {
    const vitest = await startVitest([], {
      config: false,
      run: true,
      include: [file],
      testTimeout: 0,
      maxWorkers: 1,
      maxConcurrency: concurrency,
      globals: true,
      // Only the replay log may contain holdout names, not the GitHub step summary.
      reporters: ["default"],
    });
    try {
      const modules = vitest.state.getTestModules();
      if (process.exitCode || modules.length !== 1 || !modules[0].ok()) {
        throw new Error("Replay suite did not finish successfully");
      }
    } finally {
      await vitest.close();
    }
  } finally {
    if (previous === undefined) delete process.env[RUN_ENV];
    else process.env[RUN_ENV] = previous;
  }
};
