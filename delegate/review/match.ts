import type { Finding, PostedFinding } from "./schema";

// How far a re-emitted finding's line may move and still be considered the
// same prior finding. A finding anchors to a changed line; a nearby edit can
// shift it a line or two, but a move beyond this is a new finding, not a
// carried one.
export const PRIOR_MATCH_WINDOW = 10;

// Dice over unique body tokens normalizes for body length. In omni#4501,
// the unrelated pair scored 0.330 and later Peerly rewordings scored 0.691
// or higher. A 0.50 minimum leaves room for drift without matching that pair.
const MIN_BODY_SIMILARITY = 0.5;

const tokens = (body: string): Set<string> =>
  new Set(body.toLowerCase().match(/[a-z0-9]+/g) ?? []);

// 0 when the two spans overlap, otherwise the number of lines between them.
const lineDistance = (finding: Finding, prior: PostedFinding): number => {
  const priorEnd = prior.endLine ?? prior.line;
  const findingEnd = finding.endLine ?? finding.line;
  if (finding.line <= priorEnd && prior.line <= findingEnd) return 0;
  return finding.line > priorEnd ? finding.line - priorEnd : prior.line - findingEnd;
};

export interface PriorMatch {
  prior: PostedFinding;
  distance: number;
  overlap: number;
}

// Both matchers require the same path and category, nearby or overlapping
// lines, and enough body similarity. Tokenless bodies cannot match.
const candidateMatch = (
  finding: Finding,
  prior: PostedFinding,
): PriorMatch | undefined => {
  if (prior.path !== finding.path || prior.category !== finding.category) return undefined;
  const distance = lineDistance(finding, prior);
  if (distance > PRIOR_MATCH_WINDOW) return undefined;
  const findingTokens = tokens(finding.body);
  const priorTokens = tokens(prior.body);
  let overlap = 0;
  for (const t of findingTokens) if (priorTokens.has(t)) overlap++;
  const total = findingTokens.size + priorTokens.size;
  if (total === 0 || (2 * overlap) / total < MIN_BODY_SIMILARITY) return undefined;
  return { prior, distance, overlap };
};

const compareMatches = (a: PriorMatch, b: PriorMatch): number =>
  a.distance - b.distance ||
  b.overlap - a.overlap ||
  a.prior.id.localeCompare(b.prior.id);

// The best eligible prior, or undefined for a fresh finding. Rank by
// closest line, then most shared body tokens, then prior id so the result
// never depends on prior iteration order.
export const matchPriorFinding = (
  finding: Finding,
  priorFindings: readonly PostedFinding[],
): PostedFinding | undefined => {
  let best: PriorMatch | undefined;
  for (const prior of priorFindings) {
    const candidate = candidateMatch(finding, prior);
    if (candidate === undefined) continue;
    if (best === undefined || compareMatches(candidate, best) < 0) best = candidate;
  }
  return best?.prior;
};

// Prior findings a completed review may treat as fixed. A run that dropped
// any finding cannot say a prior finding is fixed: the dropped finding may
// have been that prior one re-emitted with a bad field, and the model may
// simply not have emitted the rest. Return none in that case so the caller
// leaves every thread open and carries the priors forward.
export const dismissablePriorFindings = (
  priorFindings: readonly PostedFinding[],
  carriedIds: ReadonlySet<string>,
  droppedFindingCount: number,
): PostedFinding[] =>
  droppedFindingCount > 0 ? [] : priorFindings.filter((f) => !carriedIds.has(f.id));

// Prior findings not already carried, retained on the record so a run that
// dropped a finding keeps them for the next run. Returned separately from
// `carried` because these were not re-emitted: they belong on the record and
// in the body, but the posting path must not touch their threads (a resolved
// thread stays resolved rather than being reopened by a lossy run).
export const carryForwardUnmatchedPriors = (
  priorFindings: readonly PostedFinding[],
  carried: readonly PostedFinding[],
): PostedFinding[] => {
  const carriedIds = new Set(carried.map((f) => f.id));
  const added: PostedFinding[] = [];
  for (const prior of priorFindings) {
    if (carriedIds.has(prior.id)) continue;
    added.push(prior);
    carriedIds.add(prior.id);
  }
  return added;
};

export interface CarriedPlan {
  // Priors kept on the record only because a drop made "not re-emitted"
  // ambiguous. Not re-emitted.
  retained: PostedFinding[];
  // Everything that belongs on the record and in the body.
  all: PostedFinding[];
  // Findings whose threads the run may reconcile. Deliberately excludes the
  // retained priors, so a resolved thread is never reopened by a lossy run.
  reconcilable: PostedFinding[];
}

// Decide how the matched findings and the prior findings combine for a run.
// The one invariant that matters: `reconcilable` never contains a retained
// prior, while `all` always does.
export const planCarriedFindings = (
  carried: readonly PostedFinding[],
  priorFindings: readonly PostedFinding[],
  droppedFindingCount: number,
): CarriedPlan => {
  const retained =
    droppedFindingCount > 0 ? carryForwardUnmatchedPriors(priorFindings, carried) : [];
  return {
    retained,
    all: [...carried, ...retained],
    reconcilable: [...carried],
  };
};

// Assign eligible pairs globally, at most once per finding and prior, so two
// findings cannot inherit the same comment. Rank by distance, shared token
// count, and prior id as above, then by finding input order for exact ties.
// Returns an array parallel to `findings`, with undefined for fresh findings.
export const matchPriorFindings = (
  findings: readonly Finding[],
  priorFindings: readonly PostedFinding[],
): (PostedFinding | undefined)[] => {
  const edges: { index: number; match: PriorMatch }[] = [];
  findings.forEach((finding, index) => {
    for (const prior of priorFindings) {
      const match = candidateMatch(finding, prior);
      if (match !== undefined) edges.push({ index, match });
    }
  });
  edges.sort((a, b) => compareMatches(a.match, b.match) || a.index - b.index);

  const assigned: (PostedFinding | undefined)[] = findings.map(() => undefined);
  const claimed = new Set<string>();
  for (const edge of edges) {
    if (assigned[edge.index] !== undefined) continue;
    if (claimed.has(edge.match.prior.id)) continue;
    assigned[edge.index] = edge.match.prior;
    claimed.add(edge.match.prior.id);
  }
  return assigned;
};
