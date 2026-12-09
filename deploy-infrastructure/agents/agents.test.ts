import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Discovery is the whole contract: a directory under `agents/` holding an
// `agent.ts` is an agent, and it gets a Lambda. A deploy that silently skips one
// is an agent nobody can invoke, and the failure looks like a model problem.

const repoRoot = join(__dirname, "..", "..");

const source = () =>
  readFileSync(join(__dirname, "index.ts"), "utf8");

describe("agent deployment", () => {
  it("discovers agents by the same rule the registry uses", () => {
    // Both sides look for `agent.ts`. If one changed to a different convention,
    // the deploy and the runtime would disagree about what an agent is.
    assert.match(source(), /"agent\.ts"/);
    const codegen = readFileSync(join(repoRoot, "agents", "codegen.ts"), "utf8");
    assert.match(codegen, /'agent\.ts'/);
  });

  it("takes an explicit provider", () => {
    // `deploy.sh` disables the default provider, so a resource that omitted one
    // would fail the apply. Asserting the argument shape keeps the next resource
    // added to this file from being the one that forgets.
    assert.match(source(), /provider: aws\.Provider/);
    assert.match(source(), /\{ provider \}/);
  });

  it("does not retry an invocation", () => {
    // A retry re-runs a verdict that already spent money and may already have
    // reported, so the invoke config pins retries to zero.
    assert.match(source(), /maximumRetryAttempts: 0/);
  });

  it("gives the function the asynchronous ceiling, not the old one", () => {
    // 900 seconds. A run that approaches it is looping, but fifteen minutes cut
    // legitimate runs, which is why the number matters enough to assert.
    assert.match(source(), /timeout: 900/);
  });
});
