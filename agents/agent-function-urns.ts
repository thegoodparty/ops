#!/usr/bin/env tsx
// Prints the two Pulumi `--exclude` patterns for the agent functions and their
// async invoke configs, one per line.
//
// `deploy.sh` passes whatever this prints to `pulumi up --exclude`, so the
// patterns are derived from the same `agentIds` discovery and the same
// `agentFunctionName` the stack uses, rather than written out a second time in
// the workflow. An excluded function must not match the ECR repository.
import { agentIds } from "../deploy-infrastructure/agents/index";
import { join } from "node:path";

// Exported so a test can check the patterns without touching the filesystem.
export const excludePatterns = (ids: string[]): string[] => [
  ...ids.map((id) => `urn:pulumi:*::*::aws:lambda/function:Function::agent-${id}`),
  ...ids.map(
    (id) =>
      `urn:pulumi:*::*::aws:lambda/functionEventInvokeConfig:FunctionEventInvokeConfig::agent-${id}-async`,
  ),
];

if (require.main === module) {
  const root = join(__dirname, "..");
  process.stdout.write(excludePatterns(agentIds(join(root, "agents"))).join("\n"));
}
