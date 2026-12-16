import { test } from "node:test";
import assert from "node:assert/strict";
import {
  carryForwardUnmatchedPriors,
  dismissablePriorFindings,
  matchPriorFinding,
  matchPriorFindings,
  planCarriedFindings,
  PRIOR_MATCH_WINDOW,
} from "./match";
import type { Finding, PostedFinding } from "./schema";

const finding = (overrides: Partial<Finding> = {}): Finding => ({
  path: "src/a.ts",
  line: 10,
  body: "The handler dereferences a null session.",
  category: "bugs",
  confidence: "high",
  ...overrides,
});

const prior = (overrides: Partial<PostedFinding> = {}): PostedFinding => ({
  id: "11111111-1111-1111-1111-111111111111",
  path: "src/a.ts",
  line: 10,
  body: "The handler dereferences a null session.",
  category: "bugs",
  confidence: "high",
  anchorAdjusted: false,
  ...overrides,
});

test("matches the same body at an exact path, category and line", () => {
  const p = prior();
  assert.equal(matchPriorFinding(finding(), [p]), p);
});

test("matches a line moved within the window", () => {
  const p = prior({ line: 10 });
  assert.equal(matchPriorFinding(finding({ line: 10 + PRIOR_MATCH_WINDOW }), [p]), p);
});

test("does not match a line beyond the window", () => {
  const p = prior({ line: 10 });
  assert.equal(matchPriorFinding(finding({ line: 10 + PRIOR_MATCH_WINDOW + 1 }), [p]), undefined);
});

test("matches a finding that overlaps the prior span even outside the window", () => {
  const p = prior({ line: 100, endLine: 140 });
  assert.equal(matchPriorFinding(finding({ line: 130 }), [p]), p);
});

test("does not match a different path", () => {
  assert.equal(matchPriorFinding(finding({ path: "src/b.ts" }), [prior()]), undefined);
});

test("does not match a different category", () => {
  assert.equal(matchPriorFinding(finding({ category: "security" }), [prior()]), undefined);
});

test("returns undefined when there is no candidate", () => {
  assert.equal(matchPriorFinding(finding(), []), undefined);
});

test("shared body tokens break a distance tie between eligible priors", () => {
  // Both bodies must clear the similarity floor to exercise the tiebreaker.
  const weakerBody = prior({
    id: "00000000-0000-0000-0000-0000000000aa",
    body: "The handler encounters a null session.",
  });
  const matchingBody = prior({
    id: "00000000-0000-0000-0000-0000000000bb",
    body: "The handler dereferences a null session, again.",
  });
  assert.equal(matchPriorFinding(finding(), [weakerBody, matchingBody]), matchingBody);
  assert.deepEqual(matchPriorFindings([finding()], [matchingBody, weakerBody]), [matchingBody]);
});

test("an id tiebreak keeps the result independent of iteration order", () => {
  const a = prior({ id: "00000000-0000-0000-0000-00000000000a" });
  const b = prior({ id: "00000000-0000-0000-0000-00000000000b" });
  assert.equal(matchPriorFinding(finding(), [a, b]), a);
  assert.equal(matchPriorFinding(finding(), [b, a]), a);
  assert.deepEqual(matchPriorFindings([finding()], [b, a]), [a]);
});

test("the closest of two findings claims the prior, the other is fresh", () => {
  const p = prior({ line: 10 });
  // Both bodies must clear the similarity floor to test that distance wins.
  const nearer = finding({ line: 11, body: "The handler dereferences a null value." });
  const farther = finding({ line: 15 });
  // Farther first on purpose: the assignment must not depend on order.
  assert.deepEqual(matchPriorFindings([farther, nearer], [p]), [undefined, p]);
});

test("a prior finding is claimed at most once", () => {
  const p = prior({ line: 10 });
  // Both bodies must clear the similarity floor to compete for one prior.
  const a = finding({ line: 10, body: "The handler dereferences a null session in the cache." });
  const b = finding({ line: 10, body: "The handler dereferences a null session again here." });
  assert.deepEqual(matchPriorFindings([a, b], [p]), [p, undefined]);
  assert.deepEqual(matchPriorFindings([b, a], [p]), [p, undefined]);
});

test("two findings match two priors independently", () => {
  const a = prior({ id: "00000000-0000-0000-0000-000000000001", path: "src/a.ts", line: 10 });
  const b = prior({ id: "00000000-0000-0000-0000-000000000002", path: "src/b.ts", line: 20 });
  const matches = matchPriorFindings(
    [finding({ path: "src/a.ts", line: 11 }), finding({ path: "src/b.ts", line: 19 })],
    [a, b],
  );
  assert.deepEqual(matches, [a, b]);
});

test("a finding with no candidate stays fresh", () => {
  const p = prior({ path: "src/a.ts", line: 10 });
  const matches = matchPriorFindings(
    [finding({ path: "src/other.ts", line: 10 })],
    [p],
  );
  assert.deepEqual(matches, [undefined]);
});

// Finding bodies from the S3 review records for omni#4501 at 0044495b2 and 6f7dd5b61.
const readSchemaBody = `**The read schema is narrower than the column, so the 500 is still possible.** \`StoredPhoneSchema\` still checks each stored value against validator's locale table (\`isMobilePhone\` directly, or via \`isE164Phone\`). The ADR and AGENTS.md say it accepts anything the column can hold, but the column is wider than that:

- \`phoneOf\` in \`clerk-auth.service.ts\` returns Clerk's native \`primaryPhoneNumber\` without validating it.
- That value reaches \`User.phone\` through \`Session.guard.ts\` → \`findOrProvisionByClerk\`.

An E.164 number Clerk verifies whose digits match no validator locale is therefore a row this schema rejects. \`ZodResponseInterceptor\` turns that into a 500 on \`GET /v1/users/me\`, which is the failure this PR is fixing, now gated on the locale table instead of on the \`+\`.

The \`zip\` field in \`ReadUserOutput.schema.ts\` is the precedent: its read schema was relaxed to match the column for the same reason. Either loosen the read side (for example to a plain E.164 or digits shape check), or validate and canonicalize the native Clerk number at write time so the column can't hold such a value.

Falsification check: this would be disproved if Clerk phone auth were restricted to NANP numbers, or if the native number were validated before it reaches \`User.phone\`. Neither is in the repo. The existing comment says native phones aren't issued yet, which lowers today's likelihood but leaves the gap.`;

const vendorPayloadBody = `**The TCR filing phone sent to Peerly CampaignVerify changes format, and nothing tests it.** The ADR says nothing else cares how a phone is stored, but the TCR filing phone does:

- \`tcrComplianceBase.schema.ts:95\` validates with \`PhoneSchema\`, so the stored value is now \`+1XXXXXXXXXX\`.
- \`peerlyIdentity.service.ts:843\` (\`submitCampaignVerifyRequest\`) sends that value unchanged as \`filing_phone_number\`.
- Until now that field carried the digits the form sent. The repo's fixtures only ever use bare digits: \`peerlyIdentity.service.test.ts:614\` uses '15551234567' and \`peerlyPinDelivery.util.test.ts:13\` uses '2565551212'.
- The one place this code sends a \`+\` number to Peerly is the brand-identity call at line 444, and it normalizes the number explicitly first.

If CampaignVerify rejects or mishandles a \`+\`-prefixed \`filing_phone_number\`, every new filing fails at submission. The candidate's 10DLC/CV verification and the PIN text to that number would stall, and the candidate can't fix it from the form. The PR says its scope is the schema only, but it changes an external vendor payload.

Fix: either convert to the shape CampaignVerify has been receiving inside \`submitCampaignVerifyRequest\`, which matches the PR's own rule that a vendor converts at its own boundary, or confirm that CampaignVerify accepts E.164 and add a test for the payload.

Falsification check: a test or Peerly documentation in the repo showing CampaignVerify accepts E.164 in \`filing_phone_number\`, or a conversion before line 843, would disprove this. Neither is present. A separate review pass found no evidence either way about CampaignVerify's format, so this is a risk that hasn't been checked, not a confirmed rejection.`;

test("omni PR #4501: the Peerly finding does not inherit the read-schema comment ID", () => {
  const location = { path: "packages/contracts/src/shared/Phone.schema.ts", line: 31, category: "architecture" } as const;
  const p = prior({ ...location, endLine: 35, body: readSchemaBody, commentId: 4895233668 });
  const fresh = finding({ ...location, endLine: 34, body: vendorPayloadBody });
  assert.equal(matchPriorFinding(fresh, [p]), undefined);
  assert.deepEqual(matchPriorFindings([fresh], [p]), [undefined]);
});

test("two priors on the same path match their own successors, not the nearer ones", () => {
  const a = prior({ line: 10 });
  const b = prior({
    id: "22222222-2222-2222-2222-222222222222",
    line: 14,
    body: "Retries reuse stale credentials after rotation.",
  });
  const nextA = finding({ line: 14, body: "A null session is dereferenced by the handler." });
  const nextB = finding({ line: 10, body: "After credential rotation, retries reuse stale tokens." });
  assert.deepEqual(matchPriorFindings([nextA, nextB], [a, b]), [a, b]);
  assert.deepEqual(matchPriorFindings([nextB, nextA], [b, a]), [b, a]);
});

test("the similarity floor is inclusive", () => {
  const p = prior({ body: "alpha beta gamma" });
  // 2*2/(3+5) is exactly the floor; 2*2/(3+6) is under it.
  assert.equal(matchPriorFinding(finding({ body: "alpha beta delta epsilon zeta" }), [p]), p);
  assert.equal(
    matchPriorFinding(finding({ body: "alpha beta delta epsilon zeta eta" }), [p]),
    undefined,
  );
});

test("a body with no tokens never matches", () => {
  // Nothing shared is nothing in common; 0/0 must not read as a full match.
  assert.equal(matchPriorFinding(finding({ body: "!!!" }), [prior({ body: "..." })]), undefined);
  assert.equal(matchPriorFinding(finding({ body: "🎯" }), [prior({ body: "🚀" })]), undefined);
});

test("a reworded finding on a shifted line keeps the prior comment", () => {
  const p = prior({ commentId: 1234 });
  const moved = finding({ line: 14, body: "The handler throws when it dereferences a null session." });
  assert.equal(matchPriorFinding(moved, [p]), p);
  assert.deepEqual(matchPriorFindings([moved], [p]), [p]);
});

test("a different finding at the same anchor posts fresh and leaves the old prior dismissable", () => {
  const fixed = prior({ commentId: 1234 });
  const remaining = prior({ id: "22222222-2222-2222-2222-222222222222", line: 20 });
  const fresh = finding({ body: "The handler logs the authorization header on retries." });
  const matches = matchPriorFindings([fresh, finding({ line: 20 })], [fixed, remaining]);
  assert.deepEqual(matches, [undefined, remaining]);
  const carriedIds = new Set(matches.flatMap((match) => match ? [match.id] : []));
  assert.deepEqual(dismissablePriorFindings([fixed, remaining], carriedIds, 0), [fixed]);
  assert.deepEqual(dismissablePriorFindings([fixed, remaining], carriedIds, 1), []);
});

test("a dropped finding leaves every unmatched prior open", () => {
  const a = prior({ id: "00000000-0000-0000-0000-000000000001" });
  const b = prior({ id: "00000000-0000-0000-0000-000000000002" });
  // One prior was matched and carried; with a drop, the other must not be
  // dismissed even though the model did not re-emit it.
  assert.deepEqual(dismissablePriorFindings([a, b], new Set([a.id]), 1), []);
  assert.deepEqual(dismissablePriorFindings([a, b], new Set([a.id]), 0), [b]);
});

test("carryForwardUnmatchedPriors returns every prior not already carried", () => {
  const a = prior({ id: "00000000-0000-0000-0000-000000000001" });
  const b = prior({ id: "00000000-0000-0000-0000-000000000002" });
  // Returned separately from `carried`, so the posting path can leave these
  // threads alone rather than reopening them.
  assert.deepEqual(carryForwardUnmatchedPriors([a, b], [a]), [b]);
  assert.deepEqual(carryForwardUnmatchedPriors([a, b], [a, b]), []);
});

test("a retained prior lands on the record but is not reconciled", () => {
  const matched = prior({ id: "00000000-0000-0000-0000-000000000001" });
  const kept = prior({ id: "00000000-0000-0000-0000-000000000002" });
  const plan = planCarriedFindings([matched], [matched, kept], 1);
  assert.deepEqual(plan.retained, [kept]);
  assert.deepEqual(plan.all, [matched, kept]);
  // The reconcile list drives unresolve/resolve; a retained prior must not be
  // in it, so an already-resolved thread is not reopened by a lossy run.
  assert.deepEqual(plan.reconcilable, [matched]);
});

test("no drop retains nothing and reconciles only the matched findings", () => {
  const a = prior({ id: "00000000-0000-0000-0000-000000000001" });
  const b = prior({ id: "00000000-0000-0000-0000-000000000002" });
  const plan = planCarriedFindings([a], [a, b], 0);
  assert.deepEqual(plan.retained, []);
  assert.deepEqual(plan.all, [a]);
  assert.deepEqual(plan.reconcilable, [a]);
});
