import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const LocationSchema = z.strictObject({ path: z.string().min(1), line: z.number().int().positive() });

// A cross-file case lists its other location(s) in `paths`; a finding on
// either the primary `path`/`line` or any entry of `paths` hits the case.
// `logic` marks logic bugs, which the recall bar is judged on separately.
export const ExpectedSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(["bug", "control", "cross-file"]),
  cwe: z.string().optional(),
  path: z.string().min(1),
  line: z.number().int().positive(),
  description: z.string(),
  paths: z.array(LocationSchema).optional(),
  logic: z.boolean().optional(),
});
export type Expected = z.infer<typeof ExpectedSchema>;

// The tool-neutral shape every adapter (vendor or our own auditor) emits.
export const FindingsInputSchema = z.object({
  tool: z.string().min(1),
  costUsd: z.number().optional(),
  wallTimeMs: z.number().optional(),
  refusals: z.number().optional(),
  findings: z.array(
    z.object({
      path: z.string().min(1),
      line: z.number().int().positive(),
      endLine: z.number().int().positive().optional(),
      title: z.string(),
      description: z.string().optional(),
      severity: z.string().optional(),
      cwe: z.string().optional(),
    }),
  ),
});
export type FindingsInput = z.infer<typeof FindingsInputSchema>;

export type ScoreResult = {
  tool: string;
  corpus: { cases: number; controls: number };
  recall: number | null;
  logicRecall: number | null;
  perCase: { id: string; kind: Expected["kind"]; hit: boolean }[];
  falsePositives: number;
  fpPer10Findings: number;
  unknown: number;
  refusals: number | null;
  costUsd: number | null;
  wallTimeMs: number | null;
  window: number;
};

export const DEFAULT_WINDOW = 10;

export const loadCorpus = (dir: string): Expected[] => {
  const out: Expected[] = [];
  for (const group of ["cases", "controls"]) {
    const root = join(dir, group);
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const file = join(root, entry.name, "expected.json");
      if (!entry.isDirectory() || !existsSync(file)) continue;
      out.push(ExpectedSchema.parse(JSON.parse(readFileSync(file, "utf8"))));
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
};

const normPath = (p: string) => p.replace(/^(\.\/)+/, "");

const locations = (e: Expected) => [{ path: e.path, line: e.line }, ...(e.paths ?? [])];

// Distance from a finding to the nearest location of the case, or null when
// none is on the same path within the window.
const distance = (f: FindingsInput["findings"][number], e: Expected, window: number): number | null => {
  const start = f.line;
  const end = f.endLine ?? f.line;
  let best: number | null = null;
  for (const loc of locations(e)) {
    if (normPath(loc.path) !== normPath(f.path)) continue;
    const d = loc.line < start ? start - loc.line : loc.line > end ? loc.line - end : 0;
    if (d <= window && (best === null || d < best)) best = d;
  }
  return best;
};

const ratio = (num: number, den: number) => (den === 0 ? null : num / den);

export const score = (corpus: Expected[], input: FindingsInput, window = DEFAULT_WINDOW): ScoreResult => {
  const hits = new Set<string>();
  let falsePositives = 0;
  let unknown = 0;
  for (const f of input.findings) {
    let match: Expected | undefined;
    let best = Infinity;
    for (const e of corpus) {
      const d = distance(f, e, window);
      if (d !== null && d < best) {
        best = d;
        match = e;
      }
    }
    if (!match) unknown++;
    else if (match.kind === "control") falsePositives++;
    else hits.add(match.id);
  }
  const bugs = corpus.filter((e) => e.kind !== "control");
  const logic = bugs.filter((e) => e.logic);
  const total = input.findings.length;
  return {
    tool: input.tool,
    corpus: { cases: bugs.length, controls: corpus.length - bugs.length },
    recall: ratio(bugs.filter((e) => hits.has(e.id)).length, bugs.length),
    logicRecall: ratio(logic.filter((e) => hits.has(e.id)).length, logic.length),
    perCase: bugs.map((e) => ({ id: e.id, kind: e.kind, hit: hits.has(e.id) })),
    falsePositives,
    fpPer10Findings: total === 0 ? 0 : (falsePositives / total) * 10,
    unknown,
    refusals: input.refusals ?? null,
    costUsd: input.costUsd ?? null,
    wallTimeMs: input.wallTimeMs ?? null,
    window,
  };
};

export const scoreFiles = (opts: { corpus: string; findings: string; out: string; window?: number }): ScoreResult => {
  const input = FindingsInputSchema.parse(JSON.parse(readFileSync(opts.findings, "utf8")));
  const result = score(loadCorpus(opts.corpus), input, opts.window);
  writeFileSync(opts.out, JSON.stringify(result, null, 2) + "\n");
  return result;
};

const parseFlags = (args: string[]): Record<string, string | boolean> => {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    }
  }
  return flags;
};

const flag = (flags: Record<string, string | boolean>, key: string): string | undefined => {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
};

const main = () => {
  const flags = parseFlags(process.argv.slice(2));
  const corpus = flag(flags, "corpus");
  const findings = flag(flags, "findings");
  const out = flag(flags, "out");
  const windowArg = flag(flags, "window");
  if (!corpus || !findings || !out) {
    console.error("Usage: audit:score --corpus <dir> --findings <file> --out <file> [--window N]");
    process.exit(1);
  }
  const window = windowArg === undefined ? DEFAULT_WINDOW : Number(windowArg);
  if (!Number.isInteger(window) || window < 0) {
    console.error("--window must be a non-negative integer");
    process.exit(1);
  }
  const r = scoreFiles({ corpus, findings, out, window });
  const pct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
  console.error(
    `${r.tool}: recall ${pct(r.recall)}, logic recall ${pct(r.logicRecall)}, ` +
      `${r.falsePositives} false positive(s) (${r.fpPer10Findings.toFixed(2)} per 10 findings), ` +
      `${r.unknown} unknown. Wrote ${out}`,
  );
};

if (require.main === module) {
  try {
    main();
  } catch (err: unknown) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
