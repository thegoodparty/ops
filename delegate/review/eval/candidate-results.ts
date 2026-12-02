import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The candidate writes its own results, and the gate reads them. So what it
// wrote is checked before it is read: a case directory the manifest names, and
// inside it only `run-<n>.json` files, each saying it is that case's run on the
// candidate's variant. A symlink anywhere in that tree is refused even when it
// points at a real result, because following one would let a candidate point
// the gate at a path it does not own rather than produce its own answer.

export interface ResultTree {
  /** Case ids the manifest names: the only directories that may appear. */
  caseIds: string[];
  /** Directories the candidate wrote, with the result files found in each. */
  cases: { id: string; results: number }[];
  /** Anything not a result: named, in the report, and a failure. */
  rejected: string[];
  results: number;
}

const RESULT_FILE = /^run-\d+\.json$/;
const JUDGE_FILE = /^run-\d+\.judge\.json$/;
// A result file is read by the gate as `{ caseId, variant, output }`, so the two
// fields that say which run it is are checked against where it was found: a
// result copied in from another case, or from a run of a different variant,
// would otherwise be scored as this case's answer. The rest of the shape is
// `replay.ts`'s and is left to the scorer, which reads it defensively already.
const describesItself = (path: string, id: string, variant: string): string | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch (err) {
    return (err as Error).message.split("\n")[0];
  }
  if (typeof parsed !== "object" || parsed === null) return "not an object";
  const r = parsed as Record<string, unknown>;
  if (r.caseId !== id) return `caseId is ${JSON.stringify(r.caseId)}, not ${id}`;
  // The variant is what ties a result to the side that produced it. Without
  // this a candidate could write main's variant label and have its runs read as
  // the baseline.
  if (variant !== "" && r.variant !== variant) {
    return `variant is ${JSON.stringify(r.variant)}, not ${variant}`;
  }
  return undefined;
};

export const inspectResults = (out: string, caseIds: string[], variant = ""): ResultTree => {
  const named = new Set(caseIds);
  const cases: ResultTree["cases"] = [];
  const rejected: string[] = [];
  let results = 0;
  let entries: string[];
  try {
    entries = readdirSync(out);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { caseIds, cases, rejected: ["."], results };
    throw err;
  }
  for (const entry of entries) {
    const dir = join(out, entry);
    if (!named.has(entry)) {
      rejected.push(`${entry}: not a case the manifest names`);
      continue;
    }
    // lstat, not stat: a symlinked case directory is refused rather than
    // resolved to whatever it points at.
    if (lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory()) {
      rejected.push(`${entry}: not a directory`);
      continue;
    }
    let count = 0;
    for (const file of readdirSync(dir)) {
      const path = join(dir, file);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        rejected.push(`${entry}/${file}: not a regular file`);
        continue;
      }
      if (RESULT_FILE.test(file)) {
        const why = describesItself(path, entry, variant);
        if (why !== undefined) rejected.push(`${entry}/${file}: ${why}`);
        else count++;
      } else if (JUDGE_FILE.test(file)) {
        // A replay does not judge: `replay.ts` reports a block as "reason not
        // judged" and the block judge runs at scoring time, on the trusted
        // side. A judge file here is therefore *only* something the
        // candidate's own code wrote, and its cache key is a hash of the
        // findings the candidate wrote too, so a candidate could forge a
        // matching verdict and pass a block case it failed. It is refused and
        // removed rather than trusted.
        rejected.push(`${entry}/${file}: a replay does not judge, so this was not produced by one`);
      } else {
        rejected.push(`${entry}/${file}: not a result`);
      }
    }
    results += count;
    cases.push({ id: entry, results: count });
  }
  return { caseIds, cases, rejected, results };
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
  if (flags.out === undefined || flags.cases === undefined) {
    throw new Error("--out and --cases are required");
  }
  // The manifest is main's snapshot, not the candidate's: the ids it names are
  // the ids a directory may have.
  const manifest = JSON.parse(readFileSync(join(flags.cases, "manifest.json"), "utf-8")) as { id: string }[];
  const tree = inspectResults(flags.out, manifest.map((c) => c.id), flags.variant ?? "");
  console.log(`the candidate wrote ${tree.results} result file(s) in ${tree.cases.length} case director(ies)`);
  for (const bad of tree.rejected.slice(0, 20)) console.error(JSON.stringify(bad));
  if (tree.rejected.length > 0) process.exit(1);
};

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(JSON.stringify(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }
}
