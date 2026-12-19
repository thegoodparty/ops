import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";

import type { BifrostIngress } from "./ingress";

/**
 * The token door's public route: `POST /mint` on the gateway's own hostname,
 * forwarded to the vk-mint Lambda as an ALB Lambda target.
 *
 * The Function URL stays as it is, `AWS_IAM` and private to SigV4 callers, so
 * the person path is unchanged. This route is the second door: the caller is
 * not an AWS principal with a session, it is a GitHub Actions job or another
 * account's role that fetched a JWT from its issuer, and it presents that
 * token as `Authorization: Bearer <jwt>`. The handler verifies it against the
 * issuer's JWKS and resolves the role (see `bifrost/inference-identities.ts`);
 * nothing about this route is authorised by the network, only by the token.
 *
 * Why the ALB and not a second Function URL: a Function URL is only reachable
 * at `<id>.lambda-url.<region>.on.aws`, an AWS-owned hostname that cannot
 * carry a certificate or a name this deployment owns. The ALB already owns
 * `bifrost.workbench.goodparty.org` with a validated certificate, so one
 * Lambda target group, one invoke permission and one listener rule is the
 * whole addition — no new certificate, no new record, no new hostname.
 *
 * The ALB invokes the function directly (no network hop), so the mint's
 * security group and VPC attachment are unchanged. The permission is scoped to
 * this target group's ARN, which is the confused-deputy guard AWS documents
 * for Lambda targets.
 */

export const MINT_HOSTNAME_PATHS = ["/mint"] as const;

/**
 * Priority 25: free, and above the inference rule (30) so `/mint` is matched
 * before any broader inference pattern could. The table's existing priorities
 * are 10, 20, 30 and 50 (`ingress.ts`).
 */
export const MINT_RULE_PRIORITY = 25;

export const MINT_TARGET_GROUP_NAME = "bifrost-vk-mint";

export const createBifrostMintIngress = (args: {
  provider: aws.Provider;
  ingress: BifrostIngress;
  /** The mint Lambda's ARN: the target the ALB forwards to. */
  functionArn: pulumi.Input<string>;
  /** The Lambda's name, for the invoke permission's function name. */
  functionName: pulumi.Input<string>;
}) => {
  const { provider, ingress, functionArn, functionName } = args;

  const targetGroup = new aws.lb.TargetGroup(
    "vkMintTargetGroup",
    {
      name: MINT_TARGET_GROUP_NAME,
      // A Lambda target group has no port and no VPC: the ALB invokes the
      // function through the Lambda API rather than over the network.
      targetType: "lambda",
      tags: { Name: MINT_TARGET_GROUP_NAME },
    },
    { provider },
  );

  // The permission the ALB needs to invoke the function, scoped to this target
  // group's own ARN. Without the source-arn any account's load balancer could
  // invoke a function that mints a key from a token it is shown. It has to
  // exist before the attachment: `RegisterTargets` on a lambda target group
  // fails with AccessDenied until the ELB principal may invoke the function,
  // so the attachment depends on this, not the other way round.
  const permission = new aws.lambda.Permission(
    "vkMintAlbInvoke",
    {
      action: "lambda:InvokeFunction",
      function: functionName,
      principal: "elasticloadbalancing.amazonaws.com",
      sourceArn: targetGroup.arn,
      statementId: "bifrost-vk-mint-alb",
    },
    { provider },
  );

  const attachment = new aws.lb.TargetGroupAttachment(
    "vkMintTargetGroupAttachment",
    {
      targetGroupArn: targetGroup.arn,
      // The function ARN without a version qualifier means `$LATEST`, the same
      // function the Function URL serves.
      targetId: functionArn,
    },
    { provider, dependsOn: [permission] },
  );

  const rule = new aws.lb.ListenerRule(
    "vkMintListenerRule",
    {
      listenerArn: ingress.httpsListener.arn,
      priority: MINT_RULE_PRIORITY,
      conditions: [{ pathPattern: { values: [...MINT_HOSTNAME_PATHS] } }],
      actions: [{ type: "forward", targetGroupArn: targetGroup.arn }],
    },
    { provider },
  );

  return { targetGroup, attachment, permission, rule };
};
