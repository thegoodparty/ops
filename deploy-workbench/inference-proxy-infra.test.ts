import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { WORKBENCH_ACCOUNT_ID } from "../utils/accounts";
import { BIFROST_DISCOVERY_DNS_NAME } from "./discovery";
import { GATEWAY_SECRET_NAME, secretArnPattern } from "./ecs";
import { BIFROST_PORT } from "./network";
import { INFERENCE_IDENTITIES_PARAMETER_NAME } from "./governance-parameters";
import {
  PROXY_FUNCTION_NAME,
  PROXY_HOSTNAME,
  PROXY_INTEGRATION_TIMEOUT_MS,
  PROXY_KEY_TABLE_NAME,
  PROXY_LOG_GROUP_NAME,
  PROXY_STAGE_BURST_LIMIT,
  PROXY_STAGE_RATE_LIMIT,
  PROXY_ROLE_NAME,
  PROXY_STAGE_NAME,
  proxyEnvironment,
  proxyExecutionPolicy,
} from "./inference-proxy";

/**
 * The inference proxy's infrastructure, pinned without Pulumi: the resources
 * run through the PR's `pulumi preview`; what a unit test can hold is the
 * literals other files depend on, the streaming wiring the whole design rests
 * on, and the grants that are too easy to widen.
 */

const SOURCE = fs.readFileSync(
  path.resolve(__dirname, "inference-proxy.ts"),
  "utf8",
);
const INDEX_SOURCE = fs.readFileSync(path.resolve(__dirname, "index.ts"), "utf8");

const policy = () =>
  proxyExecutionPolicy({
    tableArn: `arn:aws:dynamodb:us-west-2:${WORKBENCH_ACCOUNT_ID}:table/${PROXY_KEY_TABLE_NAME}`,
    identitiesParameterArn: `arn:aws:ssm:us-west-2:${WORKBENCH_ACCOUNT_ID}:parameter${INFERENCE_IDENTITIES_PARAMETER_NAME}`,
    logGroupArn: `arn:aws:logs:us-west-2:${WORKBENCH_ACCOUNT_ID}:log-group:${PROXY_LOG_GROUP_NAME}`,
  });

describe("the inference proxy's API Gateway", () => {
  it("is a REST API (v1), not an HTTP API: only REST can stream and exceed 29s", () => {
    assert.match(SOURCE, /new aws\.apigateway\.RestApi\(/);
    // The v2 resources are what cannot carry this traffic; none may appear.
    assert.doesNotMatch(SOURCE, /aws\.apigatewayv2\./);
    assert.match(SOURCE, /endpointConfiguration:\s*\{\s*types:\s*"REGIONAL"\s*\}/);
  });

  it("uses the streaming Lambda invoke ARN with responseTransferMode STREAM", () => {
    assert.match(SOURCE, /uri:\s*fn\.responseStreamingInvokeArn/);
    assert.match(SOURCE, /responseTransferMode:\s*"STREAM"/);
    assert.match(SOURCE, /type:\s*"AWS_PROXY"/);
    assert.equal(PROXY_INTEGRATION_TIMEOUT_MS, 900000);
    assert.match(
      SOURCE,
      /timeoutMilliseconds:\s*PROXY_INTEGRATION_TIMEOUT_MS/,
    );
  });

  it("serves every path through one greedy proxy resource, with no gateway auth", () => {
    assert.match(SOURCE, /pathPart:\s*"\{proxy\+\}"/);
    assert.match(SOURCE, /httpMethod:\s*"ANY"/);
    assert.match(SOURCE, /authorization:\s*"NONE"/);
  });

  it("deploys a stage and maps a regional custom domain to it", () => {
    assert.match(SOURCE, /new aws\.apigateway\.Stage\(/);
    assert.match(SOURCE, /new aws\.apigateway\.DomainName\(/);
    assert.match(SOURCE, /new aws\.apigateway\.BasePathMapping\(/);
    assert.match(SOURCE, /regionalCertificateArn:\s*certificateValidation\.certificateArn/);
    assert.match(SOURCE, /stageName:\s*stage\.stageName/);
    assert.equal(PROXY_STAGE_NAME, "prod");
  });

  it("gets its own hostname and certificate, so the existing ALB listener is untouched", () => {
    assert.equal(PROXY_HOSTNAME, "inference.workbench.goodparty.org");
    // The ALB owns bifrost.workbench.goodparty.org; a name cannot alias both.
    assert.notEqual(PROXY_HOSTNAME, "bifrost.workbench.goodparty.org");
    assert.match(SOURCE, /validationMethod:\s*"DNS"/);
    // The alias follows the API Gateway's regional domain, as the ALB alias
    // follows the ALB's.
    assert.match(SOURCE, /name:\s*domainName\.regionalDomainName/);
    assert.match(SOURCE, /zoneId:\s*domainName\.regionalZoneId/);
  });

  it("lets only API Gateway invoke the function, scoped to the API", () => {
    assert.match(SOURCE, /principal:\s*"apigateway\.amazonaws\.com"/);
    assert.match(SOURCE, /sourceArn:\s*pulumi\.interpolate`\$\{restApi\.executionArn\}\/\*\/\*`/);
    assert.match(SOURCE, /action:\s*"lambda:InvokeFunction"/);
  });
});

describe("the proxy Lambda and its role", () => {
  it("reaches the task on 8080 by its private name, not through the ALB", () => {
    const environment = proxyEnvironment();
    assert.equal(
      environment.BIFROST_BASE_URL,
      `http://${BIFROST_DISCOVERY_DNS_NAME}:${BIFROST_PORT}`,
    );
    assert.doesNotMatch(environment.BIFROST_BASE_URL, /goodparty\.org/);
  });

  it("reads the identities document, the setup token and the key table, by name", () => {
    const environment = proxyEnvironment();
    assert.equal(
      environment.IDENTITIES_PARAMETER_NAME,
      INFERENCE_IDENTITIES_PARAMETER_NAME,
    );
    assert.equal(environment.SETUP_TOKEN_SECRET_NAME, GATEWAY_SECRET_NAME);
    assert.equal(environment.KEY_TABLE_NAME, PROXY_KEY_TABLE_NAME);
    assert.ok(!Object.values(environment).some((v) => /token-[a-z0-9]/i.test(v)));
  });

  it("grants the key table, the identities parameter, the setup token and logs, and nothing wider", () => {
    const statements = policy().Statement;
    const actions = statements.flatMap((s) => s.Action);
    assert.deepEqual(actions.sort(), [
      "dynamodb:DeleteItem",
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "logs:CreateLogStream",
      "logs:PutLogEvents",
      "secretsmanager:GetSecretValue",
      "ssm:GetParameter",
    ]);
    const table = statements.find((s) => s.Sid === "KeyTable");
    assert.deepEqual(table?.Resource, [
      `arn:aws:dynamodb:us-west-2:${WORKBENCH_ACCOUNT_ID}:table/${PROXY_KEY_TABLE_NAME}`,
    ]);
    const secret = statements.find((s) => s.Sid === "ReadSetupToken");
    assert.deepEqual(secret?.Resource, [secretArnPattern(GATEWAY_SECRET_NAME)]);
    assert.ok(!actions.some((a) => a.startsWith("identitystore:")));
    assert.ok(!actions.includes("kms:Decrypt"));
  });

  it("is in the gateway's private subnets, with a group that opens 8080 to the task only", () => {
    assert.match(SOURCE, /subnetIds:\s*network\.privateSubnetIds/);
    assert.match(SOURCE, /securityGroupIds:\s*\[securityGroup\.id\]/);
    assert.match(SOURCE, /referencedSecurityGroupId:\s*securityGroup\.id/);
    assert.match(SOURCE, /referencedSecurityGroupId:\s*network\.taskSecurityGroup\.id/);
  });

  it("creates the key table with a partition key and protects it", () => {
    assert.equal(PROXY_KEY_TABLE_NAME, "bifrost-inference-keys");
    assert.match(SOURCE, /hashKey:\s*PROXY_KEY_TABLE_PK/);
    assert.match(SOURCE, /protect:\s*true/);
  });

  it("names the function and role once, and wires the block into the stack", () => {
    assert.equal(PROXY_ROLE_NAME, PROXY_FUNCTION_NAME);
    assert.match(SOURCE, /name:\s*PROXY_FUNCTION_NAME/);
    assert.match(SOURCE, /name:\s*PROXY_ROLE_NAME/);
    assert.match(INDEX_SOURCE, /createBifrostInferenceProxy\(\{/);
    assert.match(INDEX_SOURCE, /identitiesParameter:\s*governance\.identities/);
    assert.match(INDEX_SOURCE, /export const bifrostInferenceProxyHostname = PROXY_HOSTNAME/);
  });

  it("does not cap concurrency below what a role's rate limit can hold open", () => {
    // A streamed response holds the slot for its whole life; a cap of 40 would
    // throttle callers the gateway would still serve.
    assert.doesNotMatch(SOURCE, /reservedConcurrentExecutions/);
  });

  it("throttles the stage, since the API has no authorizer in front of it", () => {
    assert.match(SOURCE, /new aws\.apigateway\.MethodSettings\(/);
    assert.match(SOURCE, /throttlingRateLimit:\s*PROXY_STAGE_RATE_LIMIT/);
    assert.match(SOURCE, /throttlingBurstLimit:\s*PROXY_STAGE_BURST_LIMIT/);
    assert.ok(PROXY_STAGE_RATE_LIMIT > 0);
    assert.ok(PROXY_STAGE_BURST_LIMIT >= PROXY_STAGE_RATE_LIMIT);
  });

  it("bundles the proxy handler, not the mint handler", () => {
    assert.match(SOURCE, /entryPoints:\s*\[path\.resolve\(__dirname,\s*"bifrost\/inference-proxy-handler\.ts"\)\]/);
  });
});

describe("the retired token door", () => {
  const MINT = fs.readFileSync(path.resolve(__dirname, "bifrost-vk-mint.ts"), "utf8");
  const HANDLER = fs.readFileSync(
    path.resolve(__dirname, "bifrost/vk-mint-handler.ts"),
    "utf8",
  );

  it("no longer exposes a second function or an ALB /mint route", () => {
    assert.doesNotMatch(MINT, /VK_MINT_TOKEN_FUNCTION_NAME/);
    assert.doesNotMatch(INDEX_SOURCE, /createBifrostMintIngress/);
    assert.doesNotMatch(INDEX_SOURCE, /export const bifrostMintUrl/);
  });

  it("no longer serves a token door from the mint handler", () => {
    assert.doesNotMatch(HANDLER, /identityDoor/);
    assert.doesNotMatch(HANDLER, /mintIdentityKey/);
    // The person door is unchanged: the Function URL is still AWS_IAM.
    assert.match(MINT, /authorizationType:\s*"AWS_IAM"/);
  });
});
