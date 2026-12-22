import * as aws from "@pulumi/aws";

/**
 * Outbound identity federation for the workbench account.
 *
 * Enabled so a WorkbenchAccess SSO session can obtain a JWT from STS
 * (`sts:GetWebIdentityToken`), which is what the Bifrost inference proxy
 * verifies. That is how the engineers role is meant to reach the proxy: one
 * issuer, one verification path, for people and workloads alike.
 *
 * Created here rather than imported: the feature was enabled by hand while
 * checking what a token's claims look like, and it was disabled again so the
 * apply owns it from creation. An `import` would make a read-only preview call
 * `iam:GetOutboundWebIdentityFederationInfo`, which the preview role is not
 * granted (it holds no IAM read at all by design).
 *
 * The issuer URL is assigned by AWS at enable time and is what the
 * `inference-identities.jsonc` document names for a workbench role, so it is
 * exported.
 */
export const createWorkbenchOutboundWebIdentity = (args: {
  provider: aws.Provider;
}) =>
  new aws.iam.OutboundWebIdentityFederation(
    "workbenchOutboundWebIdentity",
    {},
    { provider: args.provider },
  );
