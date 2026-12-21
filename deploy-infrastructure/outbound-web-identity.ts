import * as aws from "@pulumi/aws";

/**
 * Outbound identity federation for the infrastructure account.
 *
 * Enabling it is what lets an AWS principal in this account get a signed JWT
 * from STS (`sts:GetWebIdentityToken`), which is the credential the Bifrost
 * mint's token door verifies. Without it, an infra workload (the agent
 * Lambdas, a task role) can only authenticate by SigV4, and the mint's token
 * door accepts JWTs only.
 *
 * The resource is account-level and takes no arguments: creating it enables
 * the feature and assigns the account's issuer URL, and deleting it disables
 * the feature again. That URL is what the mint's `identity-roles.json` names
 * as a role's `issuer`, so it is exported here.
 *
 * Two facts pinned in `outbound-web-identity.test.ts`:
 *
 * - The feature is off until this applies. Enabling it is an IAM write and the
 *   infrastructure SCP does not deny it; the deploy role is administrator in
 *   this account, so the apply that runs as `pulumi-deploy` can create this.
 * - A token's `sub` is the calling principal's role ARN (verified against a
 *   real token: `arn:aws:iam::<account>:role/aws-reserved/sso.amazonaws.com/
 *   us-west-2/AWSReservedSSO_AdministratorAccess_<id>`), not the session name.
 *   So a role entry that matches an SSO session by email has to read the
 *   identity from a claim other than `sub`; that is the mint's business, not
 *   this stack's.
 */
/**
 * The issuer URL AWS assigned when the feature was enabled in 394495727159 (read
 * from `aws iam get-outbound-web-identity-federation-info`). AWS assigns it at
 * enable time and it is stable across disable/enable (verified), so the value
 * is written down here and the identity role that matches a token from this
 * account names it. A drift test in deploy-workbench compares the document's
 * literal against this constant.
 */
export const INFRASTRUCTURE_STS_ISSUER =
  "https://a1f43f8a-383f-4b73-bbab-f3d98f4d2e3e.tokens.sts.global.api.aws";

export const createOutboundWebIdentity = (args: { provider: aws.Provider }) =>
  new aws.iam.OutboundWebIdentityFederation(
    "infrastructureOutboundWebIdentity",
    {},
    { provider: args.provider },
  );
