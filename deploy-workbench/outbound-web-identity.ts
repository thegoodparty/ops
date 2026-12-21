import * as aws from "@pulumi/aws";
import { WORKBENCH_ACCOUNT_ID } from "../utils/accounts";

/**
 * Outbound identity federation for the workbench account.
 *
 * Enabled so a WorkbenchAccess SSO session can obtain a JWT from STS
 * (`sts:GetWebIdentityToken`), which is what the Bifrost mint's token door
 * verifies. That is how the engineers role is meant to reach the token door:
 * one issuer, one verification path, for people and workloads alike.
 *
 * The feature was enabled by hand while checking what a token's claims look
 * like, so this resource is imported rather than created: `import` on the
 * account id (the resource's identity is the account) adopts the existing
 * federation instead of failing on `FeatureEnabled` once per apply. The
 * import is the account id, which is immutable.
 *
 * The issuer URL is assigned by AWS at enable time and is what the mint's
 * `identity-roles.json` names for the engineers role, so it is exported.
 */
export const OUTBOUND_WEB_IDENTITY_IMPORT_ID = WORKBENCH_ACCOUNT_ID;

export const createWorkbenchOutboundWebIdentity = (args: {
  provider: aws.Provider;
}) =>
  new aws.iam.OutboundWebIdentityFederation(
    "workbenchOutboundWebIdentity",
    {},
    {
      provider: args.provider,
      import: OUTBOUND_WEB_IDENTITY_IMPORT_ID,
    },
  );
