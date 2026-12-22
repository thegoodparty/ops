import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import * as esbuild from "esbuild";
import * as path from "node:path";

import { BIFROST_DISCOVERY_DNS_NAME } from "./discovery";
import { GATEWAY_SECRET_NAME, secretArnPattern } from "./ecs";
import { INFERENCE_IDENTITIES_PARAMETER_NAME } from "./governance-parameters";
import {
  BIFROST_PORT,
  REGION,
  VPC_CIDR,
  type createWorkbenchNetwork,
} from "./network";

/**
 * The inference proxy: an API Gateway REST API (v1) in front of a Lambda that
 * verifies an identity token and forwards the request to Bifrost with a
 * server-side virtual key.
 *
 * Why a REST API with `responseTransferMode: "STREAM"`:
 *
 * - API Gateway HTTP APIs (v2) have a hard 30-second integration timeout and
 *   no response streaming; a model response takes minutes, so v2 cannot carry
 *   this traffic.
 * - A REST API's proxy integration with STREAM lets the Lambda write the
 *   response as it arrives from Bifrost, up to 15 minutes, and the integration
 *   timeout is raised to 900000 ms.
 * - An ALB Lambda target buffers the whole JSON response and cannot stream, and
 *   the ALB cannot invoke API Gateway, so the proxy cannot ride the existing
 *   `bifrost.workbench.goodparty.org` listener.
 *
 * The hostname is therefore its own name in the same zone, with its own ACM
 * certificate, so the existing listener and its routes are untouched (nothing
 * is torn down while the new door is proven).
 */

export const PROXY_HOSTNAME_NAME = "inference";
export const PROXY_HOSTNAME = `${PROXY_HOSTNAME_NAME}.workbench.goodparty.org`;

export const PROXY_FUNCTION_NAME = "bifrost-inference-proxy";
export const PROXY_ROLE_NAME = PROXY_FUNCTION_NAME;
export const PROXY_LOG_GROUP_NAME = `/aws/lambda/${PROXY_FUNCTION_NAME}`;
export const PROXY_LOG_RETENTION_DAYS = 30;
export const PROXY_TIMEOUT_SECONDS = 900;
export const PROXY_MEMORY_MB = 512;

/**
 * No reserved concurrency cap. A streamed model response holds a Lambda slot
 * for the whole stream (up to 15 minutes), so a fixed cap of 40 would refuse
 * requests at the gateway while Bifrost would still accept them: one role's
 * `workload-default` rate limit (600 requests / 5 min) is ~2 req/s, and at
 * 30-120 s per streamed answer that is tens to hundreds of concurrent streams.
 * The account's Lambda concurrency is the only ceiling, and the stage's
 * throttling below is what protects the pool from junk calls.
 */
export const PROXY_STAGE_RATE_LIMIT = 50;
export const PROXY_STAGE_BURST_LIMIT = 100;

export const PROXY_KEY_TABLE_NAME = "bifrost-inference-keys";
export const PROXY_KEY_TABLE_PK = "pk";

export const PROXY_API_NAME = "bifrost-inference-proxy";
export const PROXY_STAGE_NAME = "prod";

/** The REST API's single greedy resource: every path the caller asks for. */
export const PROXY_RESOURCE_PATH = "/{proxy+}";

/** 15 minutes, the maximum a STREAM integration accepts. */
export const PROXY_INTEGRATION_TIMEOUT_MS = 900000;

export const LAMBDA_VPC_ACCESS_POLICY_ARN =
  "arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole";

export const proxyEnvironment = (): Record<string, string> => ({
  BIFROST_BASE_URL: `http://${BIFROST_DISCOVERY_DNS_NAME}:${BIFROST_PORT}`,
  IDENTITIES_PARAMETER_NAME: INFERENCE_IDENTITIES_PARAMETER_NAME,
  SETUP_TOKEN_SECRET_NAME: GATEWAY_SECRET_NAME,
  SETUP_TOKEN_SECRET_JSON_KEY: "BIFROST_SETUP_TOKEN",
  KEY_TABLE_NAME: PROXY_KEY_TABLE_NAME,
});

export const proxyTrust = {
  Version: "2012-10-17",
  Statement: [
    {
      Effect: "Allow",
      Principal: { Service: "lambda.amazonaws.com" },
      Action: "sts:AssumeRole",
    },
  ],
} as const;

export const proxyExecutionPolicy = (args: {
  tableArn: string;
  identitiesParameterArn: string;
  logGroupArn: string;
}): {
  Version: "2012-10-17";
  Statement: Array<{
    Sid: string;
    Effect: "Allow";
    Action: string[];
    Resource: string[];
  }>;
} => ({
  Version: "2012-10-17",
  Statement: [
    {
      Sid: "KeyTable",
      Effect: "Allow",
      Action: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem"],
      Resource: [args.tableArn],
    },
    {
      Sid: "ReadIdentities",
      Effect: "Allow",
      Action: ["ssm:GetParameter"],
      Resource: [args.identitiesParameterArn],
    },
    {
      Sid: "ReadSetupToken",
      Effect: "Allow",
      Action: ["secretsmanager:GetSecretValue"],
      Resource: [secretArnPattern(GATEWAY_SECRET_NAME)],
    },
    {
      Sid: "WriteOwnLogs",
      Effect: "Allow",
      Action: ["logs:CreateLogStream", "logs:PutLogEvents"],
      Resource: [`${args.logGroupArn}:*`],
    },
  ],
});

export const buildProxyCode = (): pulumi.asset.AssetArchive => {
  const result = esbuild.buildSync({
    entryPoints: [path.resolve(__dirname, "bifrost/inference-proxy-handler.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    write: false,
    logLevel: "silent",
  });
  const output = result.outputFiles?.[0];
  if (!output) {
    throw new Error("esbuild produced no output for the inference proxy handler");
  }
  return new pulumi.asset.AssetArchive({
    "handler.js": new pulumi.asset.StringAsset(output.text),
  });
};

export const createBifrostInferenceProxy = (args: {
  provider: aws.Provider;
  network: ReturnType<typeof createWorkbenchNetwork>;
  zone: aws.route53.Zone;
  /** The published identities parameter the proxy resolves roles against. */
  identitiesParameter: aws.ssm.Parameter;
}) => {
  const { provider, network, zone, identitiesParameter } = args;
  const tags = { Name: PROXY_FUNCTION_NAME, Project: "bifrost-inference-proxy" };

  const table = new aws.dynamodb.Table(
    "bifrostInferenceKeys",
    {
      name: PROXY_KEY_TABLE_NAME,
      billingMode: "PAY_PER_REQUEST",
      hashKey: PROXY_KEY_TABLE_PK,
      attributes: [{ name: PROXY_KEY_TABLE_PK, type: "S" }],
      // The keys are the attribution and the budget state; a destroy that took
      // them would lose every role's key id.
      tags,
    },
    { provider, protect: true },
  );

  const securityGroup = new aws.ec2.SecurityGroup(
    "bifrostInferenceProxySecurityGroup",
    {
      name: "bifrost-inference-proxy",
      description:
        "Inference proxy Lambda: 8080 to the Bifrost task, 443 out for AWS APIs, DNS to the VPC resolver. No ingress rules.",
      vpcId: network.vpc.id,
      tags,
    },
    { provider },
  );

  new aws.vpc.SecurityGroupIngressRule(
    "bifrostTaskIngressInferenceProxy",
    {
      securityGroupId: network.taskSecurityGroup.id,
      description:
        "Bifrost inference from the inference proxy Lambda (streaming model responses)",
      ipProtocol: "tcp",
      fromPort: BIFROST_PORT,
      toPort: BIFROST_PORT,
      referencedSecurityGroupId: securityGroup.id,
    },
    { provider },
  );

  new aws.vpc.SecurityGroupEgressRule(
    "bifrostInferenceProxyEgressBifrost",
    {
      securityGroupId: securityGroup.id,
      description: "Bifrost on the task",
      ipProtocol: "tcp",
      fromPort: BIFROST_PORT,
      toPort: BIFROST_PORT,
      referencedSecurityGroupId: network.taskSecurityGroup.id,
    },
    { provider },
  );

  new aws.vpc.SecurityGroupEgressRule(
    "bifrostInferenceProxyEgressHttps",
    {
      securityGroupId: securityGroup.id,
      description: "AWS APIs via the NAT: DynamoDB, SSM, Secrets Manager, CloudWatch Logs",
      ipProtocol: "tcp",
      fromPort: 443,
      toPort: 443,
      cidrIpv4: "0.0.0.0/0",
    },
    { provider },
  );

  for (const protocol of ["udp", "tcp"] as const) {
    new aws.vpc.SecurityGroupEgressRule(
      `bifrostInferenceProxyEgressDns${protocol.toUpperCase()}`,
      {
        securityGroupId: securityGroup.id,
        description: `DNS to the VPC resolver (${protocol})`,
        ipProtocol: protocol,
        fromPort: 53,
        toPort: 53,
        cidrIpv4: VPC_CIDR,
      },
      { provider },
    );
  }

  const logGroup = new aws.cloudwatch.LogGroup(
    "bifrostInferenceProxyLogGroup",
    {
      name: PROXY_LOG_GROUP_NAME,
      retentionInDays: PROXY_LOG_RETENTION_DAYS,
      tags,
    },
    { provider },
  );

  const role = new aws.iam.Role(
    "bifrostInferenceProxyRole",
    {
      name: PROXY_ROLE_NAME,
      description:
        "Inference proxy Lambda: read the identities document and the gateway setup token, read/write the key table, call Bifrost on 8080, write its own logs.",
      assumeRolePolicy: JSON.stringify(proxyTrust),
      managedPolicyArns: [LAMBDA_VPC_ACCESS_POLICY_ARN],
      tags,
    },
    { provider },
  );

  const rolePolicy = new aws.iam.RolePolicy(
    "bifrostInferenceProxyRolePolicy",
    {
      name: PROXY_FUNCTION_NAME,
      role: role.name,
      policy: pulumi
        .all([table.arn, identitiesParameter.arn, logGroup.arn])
        .apply(([tableArn, identitiesParameterArn, logGroupArn]) =>
          JSON.stringify(
            proxyExecutionPolicy({
              tableArn,
              identitiesParameterArn,
              logGroupArn,
            }),
          ),
        ),
    },
    { provider },
  );

  const fn = new aws.lambda.Function(
    "bifrostInferenceProxy",
    {
      name: PROXY_FUNCTION_NAME,
      description:
        "Inference proxy: verifies an identity token and forwards the request to Bifrost with a server-side virtual key.",
      role: role.arn,
      runtime: aws.lambda.Runtime.NodeJS22dX,
      handler: "handler.handler",
      code: buildProxyCode(),
      timeout: PROXY_TIMEOUT_SECONDS,
      memorySize: PROXY_MEMORY_MB,
      vpcConfig: {
        subnetIds: network.privateSubnetIds,
        securityGroupIds: [securityGroup.id],
      },
      environment: { variables: proxyEnvironment() },
      tags,
    },
    {
      provider,
      dependsOn: [logGroup, rolePolicy, table, identitiesParameter],
    },
  );

  const restApi = new aws.apigateway.RestApi(
    "bifrostInferenceProxyApi",
    {
      name: PROXY_API_NAME,
      description:
        "Inference proxy for Bifrost. REST (v1) with response streaming: an HTTP API cannot stream and caps at 30 seconds.",
      endpointConfiguration: { types: "REGIONAL" },
      tags,
    },
    { provider },
  );

  const proxyResource = new aws.apigateway.Resource(
    "bifrostInferenceProxyResource",
    {
      restApi: restApi.id,
      parentId: restApi.rootResourceId,
      pathPart: "{proxy+}",
    },
    { provider },
  );

  const method = new aws.apigateway.Method(
    "bifrostInferenceProxyMethod",
    {
      restApi: restApi.id,
      resourceId: proxyResource.id,
      httpMethod: "ANY",
      authorization: "NONE",
      // The token is the only credential; API Gateway does not authorise.
      requestParameters: { "method.request.path.proxy": true },
    },
    { provider },
  );

  const integration = new aws.apigateway.Integration(
    "bifrostInferenceProxyIntegration",
    {
      restApi: restApi.id,
      resourceId: proxyResource.id,
      httpMethod: method.httpMethod,
      // The streaming invoke ARN is what API Gateway uses to call
      // InvokeWithResponseStream; the plain invoke ARN is rejected with
      // responseTransferMode STREAM.
      uri: fn.responseStreamingInvokeArn,
      integrationHttpMethod: "POST",
      type: "AWS_PROXY",
      responseTransferMode: "STREAM",
      timeoutMilliseconds: PROXY_INTEGRATION_TIMEOUT_MS,
    },
    { provider },
  );

  const permission = new aws.lambda.Permission(
    "bifrostInferenceProxyApiInvoke",
    {
      action: "lambda:InvokeFunction",
      function: fn.name,
      principal: "apigateway.amazonaws.com",
      sourceArn: pulumi.interpolate`${restApi.executionArn}/*/*`,
      statementId: "bifrost-inference-proxy-api",
    },
    { provider },
  );

  const deployment = new aws.apigateway.Deployment(
    "bifrostInferenceProxyDeployment",
    {
      restApi: restApi.id,
      triggers: {
        config: pulumi
          .all([integration.id, method.id, proxyResource.id])
          .apply(([a, b, c]) => `${a}:${b}:${c}`),
      },
    },
    { provider, dependsOn: [permission, integration] },
  );

  const stage = new aws.apigateway.Stage(
    "bifrostInferenceProxyStage",
    {
      restApi: restApi.id,
      deployment: deployment.id,
      stageName: PROXY_STAGE_NAME,
    },
    { provider },
  );

  // Stage throttling: the public API has no authorizer (the token is checked
  // in the Lambda), so a flood of junk calls would otherwise take every
  // Lambda slot the account has. The limit is a little above the sum of the
  // committed roles' own Bifrost rate limits, and Bifrost enforces those per
  // key; this only stops an unauthenticated flood from starving real work.
  new aws.apigateway.MethodSettings(
    "bifrostInferenceProxyThrottle",
    {
      restApi: restApi.id,
      stageName: stage.stageName,
      methodPath: "*/*",
      settings: {
        throttlingRateLimit: PROXY_STAGE_RATE_LIMIT,
        throttlingBurstLimit: PROXY_STAGE_BURST_LIMIT,
      },
    },
    { provider, dependsOn: [stage] },
  );

  const certificate = new aws.acm.Certificate(
    "bifrostInferenceProxyCertificate",
    {
      domainName: PROXY_HOSTNAME,
      validationMethod: "DNS",
      tags: { Name: PROXY_HOSTNAME },
    },
    { provider },
  );

  const domainValidation = certificate.domainValidationOptions.apply(
    (options) => options[0],
  );

  const validationRecord = new aws.route53.Record(
    "bifrostInferenceProxyCertificateValidationRecord",
    {
      zoneId: zone.zoneId,
      name: domainValidation.apply((option) => option.resourceRecordName),
      type: domainValidation.apply((option) => option.resourceRecordType),
      records: [
        domainValidation.apply((option) => option.resourceRecordValue),
      ],
      ttl: 60,
      allowOverwrite: true,
    },
    { provider },
  );

  const certificateValidation = new aws.acm.CertificateValidation(
    "bifrostInferenceProxyCertificateValidation",
    {
      certificateArn: certificate.arn,
      validationRecordFqdns: [validationRecord.fqdn],
    },
    { provider },
  );

  const domainName = new aws.apigateway.DomainName(
    "bifrostInferenceProxyDomain",
    {
      domainName: PROXY_HOSTNAME,
      // A REGIONAL REST API needs the regional certificate ARN; `certificateArn`
      // is the edge-optimized (CloudFront) form and fails validation here.
      regionalCertificateArn: certificateValidation.certificateArn,
      endpointConfiguration: { types: "REGIONAL" },
    },
    { provider },
  );

  new aws.apigateway.BasePathMapping(
    "bifrostInferenceProxyBasePathMapping",
    {
      restApi: restApi.id,
      domainName: domainName.domainName,
      stageName: stage.stageName,
      // The root: the harness points at https://<host>/v1, /anthropic, etc.
    },
    { provider },
  );

  new aws.route53.Record(
    "bifrostInferenceProxyAliasRecord",
    {
      zoneId: zone.zoneId,
      name: PROXY_HOSTNAME,
      type: "A",
      aliases: [
        {
          name: domainName.regionalDomainName,
          zoneId: domainName.regionalZoneId,
          evaluateTargetHealth: false,
        },
      ],
    },
    { provider },
  );

  return {
    table,
    function: fn,
    role,
    securityGroup,
    logGroup,
    restApi,
    stage,
    domainName,
  };
};
