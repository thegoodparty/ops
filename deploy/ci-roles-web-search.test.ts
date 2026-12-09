import { it } from "node:test";
import assert from "node:assert/strict";
import * as pulumi from "@pulumi/pulumi";
import { createCiRoles } from "./components/ci-roles";

it("grants only managed AgentCore web search to every scoped GitHub Actions role", async () => {
  await pulumi.runtime.setMocks({
    newResource: ({ name, inputs }) => ({ id: name, state: { ...inputs, arn: name } }),
    call: ({ inputs }) => inputs,
  });

  const { webSearchPolicy, webSearchAttachments } = createCiRoles();
  const { roles, arn, policy, attachedPolicies } = await new Promise<{
    roles: string[];
    arn: string;
    policy: string;
    attachedPolicies: string[];
  }>((resolve) => {
    pulumi.output({
      roles: pulumi.all(webSearchAttachments.map((attachment) => attachment.role)),
      arn: webSearchPolicy.arn,
      policy: webSearchPolicy.policy,
      attachedPolicies: pulumi.all(webSearchAttachments.map((attachment) => attachment.policyArn)),
    }).apply(resolve);
  });

  assert.deepEqual(roles.sort(), [
    "github-actions-azure-deploy",
    "github-actions-data-platform-ecr-push",
    "github-actions-delegate-eval",
    "github-actions-delegate-eval-cache-push",
    "github-actions-gcp-deploy",
    "github-actions-infrastructure-deploy",
    "github-actions-org-deploy",
    "github-actions-preview-deploy",
    "github-actions-pulumi-plan",
    "github-actions-pulumi-preview",
    "github-actions-workbench-deploy",
  ]);
  assert.deepEqual(attachedPolicies, roles.map(() => arn));
  assert.deepEqual(JSON.parse(policy), {
    Version: "2012-10-17",
    Statement: [{
      Sid: "AgentCoreWebSearch",
      Effect: "Allow",
      Action: "bedrock-agentcore:InvokeWebSearch",
      Resource: "arn:aws:bedrock-agentcore:us-west-2:aws:tool/web-search.v1",
    }],
  });
});
