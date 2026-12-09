/**
 * The repo's own `.github/CODEOWNERS`, tested against the resolver the gate
 * actually uses.
 *
 * Every other test of `gating.ts` uses a fixture document, which means nothing
 * pinned the shipped file: a reordering that moved the carve-out above
 * `/deploy/` would silently resolve the reviewer's own logic to unowned, and
 * the bot could approve a change to itself. That is the invariant this test
 * exists for, and it is why it reads the real file rather than a copy.
 *
 * The order matters because `resolveOwnership` walks the patterns from the end
 * and the first match wins, which is `CODEOWNERS`'s own last-match rule. A
 * block placed before `/deploy/` is not an error and not a warning; it is
 * simply overridden, which is the failure this pins.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCodeowners, resolveOwnership, hasStarDefault } from "./gating";

const repoRoot = join(__dirname, "..", "..");
const codeowners = readFileSync(join(repoRoot, ".github", "CODEOWNERS"), "utf-8");
const patterns = parseCodeowners(codeowners);

const ownership = (path: string) => resolveOwnership(patterns, path);

test("the shipped CODEOWNERS still has a `*` default with owners", () => {
  // Without it every path is `unmatched`, the gate cannot derive authority,
  // and every PR is flagged rather than approved.
  assert.equal(hasStarDefault(patterns), true);
});

test("each de-owned tree resolves to unowned", () => {
  // `deploy-workbench/index.ts` and `deploy-workbench/bifrost/vk-reader.ts`
  // used to be here. Step 5 of `docs/foundry-backup-provider.md` re-owned
  // `deploy-workbench/index.ts` and the managed-key guard's call chain (the
  // `bifrost/` directory, both callers, both Lambda modules, the two wiring
  // tests), so both moved to the `owned` block below. What stays unowned is the
  // rest of the tree, which is what these two paths now pin.
  for (const path of [
    "deploy-workbench/Pulumi.yaml",
    "deploy-workbench/discovery.ts",
    "deploy-org/index.ts",
    "deploy-org/policies.ts",
    "deploy-infrastructure/index.ts",
    "deploy-infrastructure/sheriff-lambda.ts",
  ]) {
    assert.equal(ownership(path), "unowned", path);
  }
});

test("the managed-key guard's call chain is re-owned, so the bot cannot approve it away", () => {
  // Step 5 of `docs/foundry-backup-provider.md`, §7.1. The guard is not an
  // enforcement layer — Bifrost refuses an Azure request itself — it is the
  // set of files that decide which `provider_configs` a managed key is given.
  // Two PRs, neither touching the validator, would otherwise be enough to give
  // every key Azure with no human review: delete the call, then add `azure` to
  // `governance-overrides.json`; or delete the template's disjointness
  // assertion and add it there.
  //
  // This is the block that pins the *position* of the re-own as well as the
  // paths: moved above the owner-less `/deploy-workbench/` line, the last-match
  // rule silently resolves every one of these back to unowned, which is the
  // failure the resolver test exists for.
  for (const path of [
    "deploy-workbench/bifrost/governance-desired-state.ts",
    "deploy-workbench/bifrost/vk-mint-template.json",
    "deploy-workbench/bifrost/governance-overrides.json",
    "deploy-workbench/bifrost/vk-mint-core.ts",
    "deploy-workbench/bifrost/vk-janitor-core.ts",
    "deploy-workbench/bifrost/vk-mint-handler.ts",
    "deploy-workbench/bifrost/vk-janitor-handler.ts",
    "deploy-workbench/governance-parameters.ts",
    "deploy-workbench/governance-parameters.test.ts",
    "deploy-workbench/scripts/preflight-governance.ts",
    "deploy-workbench/preflight-governance.test.ts",
    "deploy-workbench/bifrost-vk-mint.ts",
    "deploy-workbench/bifrost-vk-janitor.ts",
    "deploy-workbench/index.ts",
    "deploy-workbench/bifrost-vk-mint.test.ts",
    "deploy-workbench/bifrost-vk-janitor.test.ts",
  ]) {
    assert.equal(ownership(path), "owned", path);
  }
});

test("the carve-out resolves to owned, so the bot cannot approve its own logic", () => {
  // The image binding, the gating mode, the record bucket, the secret key
  // list, the dispatcher's authority and the delegate-path IAM. If the block
  // at the bottom of the file is moved above `/deploy/` this test fails,
  // which is the point: the override is order-dependent and silent.
  for (const path of [
    "deploy/components/worker.ts",
    "deploy/components/webhooks.ts",
    "deploy/index.ts",
    "deploy/deploy.sh",
    "deploy/delegate-secret.ts",
    "deploy/components/ci-roles.ts",
    "deploy/components/ci-roles/policies.ts",
    "deploy-infrastructure/delegate-bedrock.ts",
    "deploy-infrastructure/delegate-bedrock.test.ts",
  ]) {
    assert.equal(ownership(path), "owned", path);
  }
});

test("deploy/ is de-owned outside the carve-out, on purpose", () => {
  // The engineer's line: bot approval of delegate *infrastructure* is
  // accepted, and only delegate logic and authority are carved out. If one of
  // these resolves to owned, the carve-out has widened past the decision.
  for (const path of [
    "deploy/Pulumi.yaml",
    "deploy/check-secret-keys.ts",
    "deploy/components/identity-center.ts",
    "deploy/components/identity-center/policies.ts",
    "deploy/components/bifrost-vk-reader.ts",
    "deploy/components/delegate-swarm-prod-read.ts",
  ]) {
    assert.equal(ownership(path), "unowned", path);
  }
});

test("the delegate Bedrock carve-out is two files, not the infrastructure tree", () => {
  assert.equal(ownership("deploy-infrastructure/agent-swarm.ts"), "unowned");
  assert.equal(ownership("deploy-infrastructure/delegate-bedrock-other.ts"), "unowned");
});

test("paths outside the de-owned trees stay owned", () => {
  for (const path of [
    ".github/CODEOWNERS",
    ".github/workflows/deploy.yml",
    "docs/plan-gated-merges.md",
    "CLAUDE.md",
    "delegate/review/gates.ts",
    "utils/accounts.ts",
    "scripts/enable-bedrock-models.ts",
    "package.json",
    // Step 3 of docs/foundry-backup-provider.md adds this tree, and the plan's
    // section 7.1 asks the review to confirm it stays out of the opt-out list:
    // it holds the organisation's only Azure credential chain, and it is not
    // the kind of inner-loop tooling the de-owned trees were de-owned for.
    "deploy-azure/index.ts",
    "deploy-azure/deploy.sh",
    ".github/workflows/deploy-azure.yml",
    "deploy-foo/index.ts",
  ]) {
    assert.equal(ownership(path), "owned", path);
  }
});

test("the carve-out is narrower than `deploy/components/`", () => {
  // `/deploy/components/` would also own the identity center and the bifrost
  // readers, which is wider than the decision. This pins the two explicit
  // ci-roles files rather than the directory form.
  assert.equal(ownership("deploy/components/sheriff-grant.ts"), "unowned");
  assert.equal(ownership("deploy/components/ci-roles/other.ts"), "unowned");
  assert.equal(ownership("deploy/components/ci-roles/policies.ts"), "owned");
});
