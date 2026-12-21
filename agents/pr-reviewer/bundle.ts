import { isPlanPath, parsePlanBinding } from "./gating";
import type { Bundle, Plan, PriorFinding, ReviewRecord } from "./schema";
import type { createGitHub } from "./github";

export const priorFindingsFrom = (record: ReviewRecord | undefined): PriorFinding[] => {
  if (!record) return [];
  return record.findings.map((f) => ({
    path: f.path,
    line: f.line,
    body: f.body,
    category: f.category,
    headSha: record.headSha,
  }));
};

export const buildBundle = async (args: {
  repo: string;
  prNumber: number;
  github: ReturnType<typeof createGitHub>;
  priorFindings: PriorFinding[];
  resolvePlan?: boolean;
}): Promise<Bundle> => {
  const pull = await args.github.getPull(args.repo, args.prNumber);
  const headSha = pull.headSha;
  const mergeBase = await args.github.getMergeBase(args.repo, pull.baseSha, headSha);
  const diff = await args.github.getCompareDiff(args.repo, mergeBase, headSha);

  // `--no-renames` and raw bytes: the gated authority check needs both sides of a
  // move and non-ASCII paths, while an ungated run keeps the lossy list.
  const changedFiles = args.resolvePlan
    ? await args.github.getChangedFilesNoRenames(args.repo, pull.baseSha, headSha)
    : pull.changedFiles;

  let plan: Plan | undefined;
  if (args.resolvePlan) {
    const binding = parsePlanBinding(pull.body);
    const path = binding.paths.length === 1 ? binding.paths[0] : undefined;
    if (path !== undefined && isPlanPath(path) && pull.baseRef === "main") {
      const file = await args.github.getFileAtRef(args.repo, path, pull.baseRef);
      if (file !== undefined) plan = { path, blobSha: file.blobSha, text: file.text };
    }
  }

  return {
    repo: args.repo,
    prNumber: args.prNumber,
    baseRef: pull.baseRef,
    baseSha: mergeBase,
    headSha,
    author: pull.author,
    title: pull.title,
    body: pull.body,
    diff,
    changedFiles,
    priorFindings: args.priorFindings,
    ...(plan !== undefined ? { plan } : {}),
  };
};
