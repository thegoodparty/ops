import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { tool } from "ai";
import { z } from "zod";
import type { ToolSet } from "./types";
import { confineTo } from "./tool-paths";

// The reviewer's own tools, replacing the ones the Claude harness used to
// implement. Read, Grep and Glob are reimplemented here rather than proxied,
// because the point of S5 is that the tool list starts empty and the loop is
// ours: a tool we do not write is a tool whose path resolution we do not
// control, and S3's symlink finding is exactly what that costs.
//
// Each tool guards its own paths through `confineTo` — the same implementation
// `pathGuardHook` uses — so there is no spelling of a path that one accepts and
// the other refuses. That is the property S3's amendment says becomes available
// now, and it is worth having even though the literal half of the check is kept.

const MAX_READ_LINES = 2_000;

/**
 * Read's other two limits, the ones the harness Read had and this one lacked:
 * a line longer than `MAX_LINE_CHARS` is cut, and a read stops at the first
 * line that would take it past `MAX_READ_CHARS`, saying where to resume.
 *
 * Without them a single Read of a review's `diff.patch` returned whatever its
 * first 2,000 lines held. On omni#3023 that was 770 KB, almost all of it one
 * generated doc of 6,000-character lines: about 140k tokens in one tool result,
 * paid again on every later step of every deep-reviewer that read it, and the
 * request Bedrock refused as `reasoning_extraction` every time it was sent.
 */
export const MAX_LINE_CHARS = 2_000;
export const MAX_READ_CHARS = 100_000;

/** File contents as the model sees them: numbered lines, like a pager. */
const withLineNumbers = (text: string, offset: number): string =>
  text
    .split("\n")
    .map((line, i) => `${String(offset + i).padStart(6, "\t")}|${line}`)
    .join("\n");

const denyText = (path: string): string =>
  `Path is outside the review checkout: ${path}`;

/** A tool result the model reads. `isError` is the AI SDK's flag for a failed call. */
const textResult = (text: string) => text;

const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "__pycache__"]);

export type ReadToolOptions = {
  /** The directory the tools may not escape. */
  root: string;
};

/**
 * Read, Grep and Glob over the review checkout.
 *
 * Deliberately identical in behaviour to the harness tools they replace where
 * the reviewer depends on it — `file_path` / `offset` / `limit` for Read,
 * `pattern` / `path` / `glob` / `output_mode` for Grep, `pattern` / `path` for
 * Glob — because `pr-reviewer.ts`'s prompt tells the model to use them that way,
 * and the prompt is not what this step changes.
 */
export const createReadTools = (options: ReadToolOptions): ToolSet => {
  const confine = confineTo(options.root);

  const read = tool({
    description:
      "Read a file from the repository under review. Returns numbered lines, at most 2000 lines or 100000 characters per call, with lines over 2000 characters cut. Use offset and limit to read a large file in parts.",
    inputSchema: z.object({
      file_path: z.string().describe("Path to the file, absolute or relative to the repository root."),
      offset: z.number().int().min(1).optional().describe("First line to return, 1-indexed."),
      limit: z.number().int().min(1).optional().describe("How many lines to return."),
    }),
    execute: async ({ file_path, offset, limit }) => {
      const { inside, resolved } = confine.check(file_path);
      if (!inside) return denyText(file_path);
      let text: string;
      try {
        text = readFileSync(resolved, "utf-8");
      } catch (err) {
        return `Could not read ${file_path}: ${err instanceof Error ? err.message : String(err)}`;
      }
      const lines = text.split("\n");
      const start = (offset ?? 1) - 1;
      const end = Math.min(limit === undefined ? start + MAX_READ_LINES : start + limit, lines.length);
      const shown: string[] = [];
      let chars = 0;
      for (let i = start; i < end; i++) {
        const whole = lines[i]!;
        const line =
          whole.length > MAX_LINE_CHARS
            ? `${whole.slice(0, MAX_LINE_CHARS)} [line cut: ${whole.length} characters]`
            : whole;
        if (shown.length > 0 && chars + line.length + 1 > MAX_READ_CHARS) break;
        shown.push(line);
        chars += line.length + 1;
      }
      const numbered = withLineNumbers(shown.join("\n"), start + 1);
      const next = start + shown.length;
      return next < end
        ? `${numbered}\n[Stopped at ${MAX_READ_CHARS} characters. ${lines.length} lines in all; continue with offset ${next + 1}.]`
        : numbered;
    },
  });

  const grep = tool({
    description:
      "Search file contents with a JavaScript regular expression. Returns matching lines as path:line:text, or file names when output_mode is files_with_matches.",
    inputSchema: z.object({
      pattern: z.string().describe("A JavaScript regular expression."),
      path: z.string().optional().describe("File or directory to search. Defaults to the repository root."),
      glob: z.string().optional().describe('Restrict the search to files matching this glob, e.g. "*.ts".'),
      output_mode: z
        .enum(["content", "files_with_matches", "count"])
        .optional()
        .describe("content for matching lines (default), files_with_matches for paths only, count per file."),
      ignore_case: z.boolean().optional(),
    }),
    execute: async ({ pattern, path: searchPath, glob, output_mode, ignore_case }) => {
      const start = searchPath ?? ".";
      const { inside, resolved } = confine.check(start);
      if (!inside) return denyText(start);
      let re: RegExp;
      try {
        re = new RegExp(pattern, ignore_case ? "i" : "");
      } catch (err) {
        return `Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`;
      }
      const globRe = glob === undefined ? undefined : globToRegExp(glob);
      const mode = output_mode ?? "content";
      const out: string[] = [];
      let matches = 0;
      // **Visited, by real path.** A link `a -> .` resolves to the root, so it
      // passes `confine.check`; following it walks `root/a/a/a/…`. The kernel's
      // 40-symlink limit bounds that depth, which is why one loop looks
      // survivable — but two such links branch at every level, so the walk visits
      // on the order of 2^40 paths and the review hangs until the deadline kills
      // it. A set of real paths makes each directory reachable once, which is what
      // a tree walk wants anyway: a symlink to a directory already walked has no
      // content this walk has not already seen.
      const seen = new Set<string>();

      const visit = (abs: string) => {
        // **Every entry is re-checked, not just the one the model named.** A
        // checkout is controlled by the PR author, so a committed symlink
        // (`etc-link -> /etc`) is a path into the worker; `confineTo` resolves
        // through `realpath`, so the child fails this the moment the walk
        // reaches it. Checking only the start path, as this did, let a search
        // from `.` read `/proc/self/environ` through such a link.
        const inside = confine.check(abs);
        if (!inside.inside) return;
        let stat;
        try {
          stat = statSync(abs);
        } catch {
          return;
        }
        // A fifo or a device would block or never end; only these two kinds are
        // searchable.
        if (!stat.isDirectory() && !stat.isFile()) return;
        if (stat.isDirectory()) {
          // Keyed on the resolved path, so a loop or a second link to a directory
          // already walked stops here rather than under a new name.
          const real = realpathSync(abs);
          if (seen.has(real)) return;
          seen.add(real);
          let entries: string[];
          try {
            entries = readdirSync(abs);
          } catch {
            return;
          }
          for (const entry of entries) {
            if (SKIP_DIRS.has(entry)) continue;
            visit(join(abs, entry));
          }
          return;
        }
        const rel = relative(confine.root, abs);
        if (globRe !== undefined && !globRe.test(rel)) return;
        let text: string;
        try {
          text = readFileSync(abs, "utf-8");
        } catch {
          return;
        }
        if (text.includes("\u0000")) return; // binary
        const hits: string[] = [];
        text.split("\n").forEach((line, i) => {
          if (!re.test(line)) return;
          hits.push(`${rel}:${i + 1}:${line.slice(0, 400)}`);
        });
        if (hits.length === 0) return;
        matches += hits.length;
        if (mode === "content") out.push(...hits);
        else if (mode === "files_with_matches") out.push(rel);
        else out.push(`${rel}:${hits.length}`);
      };

      try {
        if (statSync(resolved).isDirectory()) visit(resolved);
        else visit(resolved);
      } catch (err) {
        return `Could not search ${start}: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (out.length === 0) return "No matches found.";
      return mode === "content" ? out.slice(0, 500).join("\n") : out.join("\n");
    },
  });

  const globTool = tool({
    description:
      "Find files by glob pattern, e.g. \"**/*.test.ts\". Returns repo-relative paths sorted by modification time.",
    inputSchema: z.object({
      pattern: z.string().describe("A glob to match against repo-relative paths."),
      path: z.string().optional().describe("Directory to search from. Defaults to the repository root."),
    }),
    execute: async ({ pattern, path: from }) => {
      const start = from ?? ".";
      const { inside, resolved } = confine.check(start);
      if (!inside) return denyText(start);
      const re = globToRegExp(pattern);
      const found: { rel: string; mtime: number }[] = [];
      // The same visited set as `Grep`, for the same reason: a pair of loop links
      // branches the walk exponentially rather than linearly.
      const seen = new Set<string>();
      const visit = (abs: string) => {
        if (!confine.check(abs).inside) return;
        let entries: string[];
        try {
          entries = readdirSync(abs);
        } catch {
          return;
        }
        let real: string;
        try {
          real = realpathSync(abs);
        } catch {
          return;
        }
        if (seen.has(real)) return;
        seen.add(real);
        for (const entry of entries) {
          if (SKIP_DIRS.has(entry)) continue;
          const child = join(abs, entry);
          // Same re-check as `Grep`: a symlink in the checkout is a path out of
          // it, and this walk is what a model uses to find one.
          if (!confine.check(child).inside) continue;
          let stat;
          try {
            stat = statSync(child);
          } catch {
            continue;
          }
          if (stat.isDirectory()) visit(child);
          else if (stat.isFile()) {
            const rel = relative(confine.root, child);
            if (re.test(rel)) found.push({ rel, mtime: stat.mtimeMs });
          }
        }
      };
      visit(resolved);
      if (found.length === 0) return "No files found.";
      return found
        .sort((a, b) => b.mtime - a.mtime)
        .map((f) => f.rel)
        .join("\n");
    },
  });

  return { Read: read, Grep: grep, Glob: globTool };
};

/**
 * A glob to a matcher over repo-relative paths.
 *
 * Small on purpose: the model writes `**\/*.ts`, `*.md` or `src/**\/*.ts`, and
 * support for character classes or brace expansion would be more code than the
 * reviewer needs. `**\/` matches zero or more directories, `*` matches within a
 * path segment, and a pattern with no `/` is matched against the basename as
 * well, which is what makes `*.ts` find `src/a.ts`.
 */
export const globToRegExp = (glob: string): RegExp => {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\u0000") // **/ -> zero or more directories
    .replace(/\*\*/g, "\u0001") // ** -> anything, crossing /
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0000/g, "(?:.*/)?")
    .replace(/\u0001/g, ".*");
  const body = `^${escaped}$`;
  // A bare filename pattern matches at any depth, which is how every glob
  // implementation a model has seen behaves.
  return glob.includes("/") ? new RegExp(body) : new RegExp(`(?:^|/)${escaped}$`);
};
