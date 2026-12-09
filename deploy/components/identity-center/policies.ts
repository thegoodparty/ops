// Inline policies for the Identity Center permission sets, in TypeScript so
// the document shape is type-checked rather than trusted. The AWS provider
// parses this field as JSON, so how it serialises does not have to match how
// AWS stores it.

import { WORKBENCH_ACCOUNT_ID } from "../../../utils/accounts";

type PolicyValue = string | string[];

/**
 * A statement names either `Action` or `NotAction`, never both and never
 * neither. AWS rejects the pair in one statement, and a statement with neither
 * matches nothing while reading as though it matches something. Modelled as a
 * union so both mistakes are a compile error rather than a policy nobody
 * notices is inert.
 */
type ActionExpression =
  | { Action: PolicyValue; NotAction?: never }
  | { NotAction: PolicyValue; Action?: never };

export type PolicyStatement = {
  Sid?: string;
  Effect: "Allow" | "Deny";
  Resource?: PolicyValue;
  NotResource?: PolicyValue;
  Condition?: Record<string, Record<string, PolicyValue>>;
} & ActionExpression;

export type PolicyDocument = {
  Version: "2012-10-17";
  Statement: PolicyStatement[];
};

/**
 * Every IAM service prefix that serves Bedrock models.
 *
 * One list, read by both the exclusion on the tag-conditioned grants in
 * `engineerAccess` and the read allow that follows it, because two copies would
 * drift and the failure mode is a service quietly reachable again. `bedrock`
 * is the foundation-model service. `bedrock-agentcore`, `bedrock-mantle` and
 * `bedrock-websearch` are separate namespaces AWS has added since, each with
 * its own prefix, so `bedrock:*` alone does not cover them. A new Bedrock-family
 * prefix has to be added here; the test in
 * `deploy/identity-center-engineer.test.ts` pins the list so a change is visible
 * in review, though nothing can detect a prefix AWS adds later.
 */
const BEDROCK_SERVICE_PREFIXES = [
  "bedrock",
  "bedrock-agentcore",
  "bedrock-mantle",
  "bedrock-websearch",
] as const;

/**
 * The AWS-managed AgentCore web search tool, as one statement.
 *
 * Shared rather than written out per set: `EngineerAccess`, `WorkbenchAccess`,
 * the scoped CI roles in `deploy/components/ci-roles.ts` (through one managed
 * policy), and `GpApiPreviewRoleBoundary` all call the same tool, and a second
 * copy is how one of them ends up scoped differently from the others without
 * anybody deciding it should be. `docs/deploy-role-trust.md` records the
 * principals.
 *
 * The resource is not a resource in any account of ours. AgentCore web search
 * is an AWS-owned managed tool, so the ARN's account field is the literal
 * string `aws` where an account id normally goes, and it must stay that: built
 * from `WORKBENCH_ACCOUNT_ID` it would be a well-formed ARN that matches
 * nothing, which fails as an `AccessDenied` at the first call rather than at
 * the apply, where there is no error to read. The region is `us-west-2`
 * because that is the region this repository and `gp-pi`'s `etc/aws-config` pin
 * for Bedrock, and the region is part of which tool is named, not decoration.
 *
 * One action on one ARN, deliberately. `bedrock-agentcore:*` would also reach
 * the browser-session and runtime surfaces, and `Resource: "*"` would admit a
 * custom tool created later, whose execution role and network settings are
 * somebody else's choice. Neither is needed to run a search. Each consumer's
 * test pins the shape for its own set
 * (`deploy/identity-center-engineer.test.ts`,
 * `deploy/ci-roles-web-search.test.ts`,
 * `deploy/identity-center-workbench.test.ts`), so widening it fails in review
 * rather than at the first query.
 */
export const agentCoreWebSearch: PolicyStatement = {
  Sid: "AgentCoreWebSearch",
  Effect: "Allow",
  Action: "bedrock-agentcore:InvokeWebSearch",
  Resource: "arn:aws:bedrock-agentcore:us-west-2:aws:tool/web-search.v1",
};

/**
 * The Bifrost virtual-key mint function's ARN.
 *
 * A literal rather than an Output: the function is created in
 * `deploy-workbench/` (step 3 of `docs/bifrost-virtual-keys.md`), a different
 * Pulumi project from this one, so there is nothing here to read it from. The
 * plan records that this is deliberate — the two applies may land in either
 * order, and until the function exists the grant below is simply inert. The
 * name is the seam the two stacks share, the same way the Lambda role names
 * are in `deploy/components/bifrost-vk-reader.ts`; renaming it on one side
 * only is an `AccessDenied` at the first mint, not an apply-time error.
 *
 * Step 4 of `docs/bifrost-virtual-keys.md`.
 */
export const BIFROST_VK_MINT_FUNCTION_ARN = `arn:aws:lambda:us-west-2:${WORKBENCH_ACCOUNT_ID}:function:bifrost-vk-mint`;

export const engineerAccess: PolicyDocument = {
  Version: "2012-10-17",
  Statement: [
    {
      Effect: "Allow",
      Action: ["s3:*"],
      Resource: "*",
    },
    {
      Effect: "Allow",
      Action: ["sqs:*"],
      Resource: "*",
    },
    {
      Sid: "DevResourceOperations",
      Effect: "Allow",
      // NotAction rather than Action: ["*"], so this blanket grant does not
      // reach the Bedrock family. Their invoke and create actions list
      // `aws:RequestTag` among their condition keys, so the tag conditions
      // below would otherwise match them. Reads are granted explicitly by
      // ReadBedrockCatalog; every other action in those services is left
      // denied. See that statement for why the exclusion lives here rather
      // than in a Deny. The AgentCore web-tool grants are scoped separately.
      NotAction: BEDROCK_SERVICE_PREFIXES.map((prefix) => `${prefix}:*`),
      Resource: "*",
      Condition: {
        StringEquals: {
          "aws:ResourceTag/Environment": "dev",
        },
      },
    },
    {
      Sid: "DevResourceCreation",
      Effect: "Allow",
      // Excludes the Bedrock family for the same reason as
      // DevResourceOperations above.
      NotAction: BEDROCK_SERVICE_PREFIXES.map((prefix) => `${prefix}:*`),
      Resource: "*",
      Condition: {
        StringEquals: {
          "aws:RequestTag/Environment": "dev",
        },
        StringNotEquals: {
          "aws:ResourceTag/Environment": ["prod", "infra"],
        },
      },
    },
    {
      Effect: "Deny",
      Action: [
        "ssm:GetParameter",
        "ssm:GetParameters",
        "ssm:GetParametersByPath",
      ],
      Resource: "*",
      Condition: {
        StringEquals: {
          "aws:ResourceTag/Environment": ["prod", "infra"],
        },
      },
    },
    {
      // Read-only Bedrock, enforced as an allowlist rather than a Deny.
      //
      // This set used to carry `bedrock:*`, which is how a laptop `pi` running
      // under the `EngineerAccess` profile invoked Claude Opus 4.6 and caused
      // Bedrock to subscribe the model in the management account on first use.
      // Bedrock enables every model by default and subscribes in the
      // background on invocation, so AWS's guidance is that the control is a
      // Deny or a scoped Allow on the invocation, not withholding a
      // subscription. The subscription mechanics are in
      // `docs/workbench-account.md` under "Adding a Bedrock model later".
      //
      // The obvious shape is a single Deny with `NotAction` over the read
      // actions, and it is wrong. IAM evaluates `NotAction` across every
      // service: with `Resource: "*"` and no condition it denies S3, SQS,
      // Transcribe and everything else this set exists for. No condition key
      // scopes a statement to one service, so the exclusion has to live on the
      // Allow side. The Bedrock-family prefixes are named out of the two
      // tag-conditioned blanket grants above. Those grants need the exclusion
      // because the invoke and create
      // actions list `aws:RequestTag` among their condition keys, so
      // `Action: ["*"]` reaches them. An action added later is then denied by
      // default rather than admitted until someone remembers this file.
      //
      // The management account is where production runs and is not the place
      // for human Bedrock traffic. The workbench account is, and since the
      // sandbox's direct invoke was removed it is reached only through the
      // Bifrost gateway, which names its models and is the intended path;
      // `AdministratorAccess` keeps invocation as the break-glass exception.
      // `WorkbenchAccess` used to be the second way in and holds no Bedrock
      // model invoke at all now (see its own note in this file). The one
      // `bedrock-agentcore` action that set does allow is the web-search tool,
      // which searches the web and invokes no model.
      //
      // Reads are also granted by the `ReadOnlyAccess` managed policy this set
      // carries; naming them here makes the intent explicit and keeps the
      // grant from depending on a policy AWS can widen or narrow.
      Sid: "ReadBedrockCatalog",
      Effect: "Allow",
      Action: BEDROCK_SERVICE_PREFIXES.flatMap((prefix) => [
        `${prefix}:Get*`,
        `${prefix}:List*`,
      ]),
      Resource: "*",
    },
    {
      // gp-api's agent web tools drive one AgentCore Browser session per run
      // over its automation stream, under the `gp-engineer` profile, which is
      // how an engineer runs and tests those tools locally. Preview task roles
      // get the same grant through `GpApiPreviewRoleBoundary`, and the two
      // hold the same actions on the same resource so a preview and a laptop
      // exercise the same browser path.
      //
      // Only the AWS-managed browser: a custom browser is account-owned and
      // could carry its own execution role and network settings. No
      // `CreateBrowser` or `DeleteBrowser` either; nothing needs to create a
      // browser resource to start a session on the managed one. The browser
      // actions are excluded from the tag-conditioned blanket grants above by
      // `BEDROCK_SERVICE_PREFIXES`, so this statement and `ReadBedrockCatalog`
      // are the only paths here.
      Sid: "AgentCoreManagedBrowser",
      Effect: "Allow",
      Action: [
        "bedrock-agentcore:StartBrowserSession",
        "bedrock-agentcore:GetBrowserSession",
        "bedrock-agentcore:ListBrowserSessions",
        "bedrock-agentcore:StopBrowserSession",
        "bedrock-agentcore:ConnectBrowserAutomationStream",
      ],
      Resource: "arn:aws:bedrock-agentcore:us-west-2:aws:browser/aws.browser.v1",
    },
    agentCoreWebSearch,
    {
      Sid: "TranscribeJobs",
      Effect: "Allow",
      Action: ["transcribe:*"],
      Resource: "*",
    },
  ],
};

export const readOnlyAccess: PolicyDocument = {
  Version: "2012-10-17",
  Statement: [
    {
      Effect: "Deny",
      Action: [
        "ssm:GetParameter",
        "ssm:GetParameters",
        "ssm:GetParametersByPath",
      ],
      Resource: "*",
      Condition: {
        StringEquals: {
          "aws:ResourceTag/Environment": "prod",
        },
      },
    },
    {
      Sid: "AssumeWorkbenchPreviewRole",
      Effect: "Allow",
      // Local previews of the workbench stack. The managed `ReadOnlyAccess`
      // policy has no `sts:AssumeRole`, and the workbench account assigns no
      // permission sets, so the one cross-account hop is granted here on
      // exactly the read-only role the PR workflow uses. The trust on the
      // other side is deploy-workbench/preview-role.ts, and the role it
      // reaches holds no permissions. See docs/pr-previews.md, step 10.
      Action: ["sts:AssumeRole"],
      Resource: `arn:aws:iam::${WORKBENCH_ACCOUNT_ID}:role/pulumi-preview`,
    },
  ],
};

export const productManager: PolicyDocument = {
  Version: "2012-10-17",
  Statement: [
    {
      Effect: "Allow",
      Action: ["s3:ListBucket"],
      Resource: [
        "arn:aws:s3:::serve-analyze-data-dev",
        "arn:aws:s3:::serve-analyze-data-qa",
        "arn:aws:s3:::serve-analyze-data-prod",
      ],
    },
    {
      Effect: "Allow",
      Action: ["s3:GetObject", "s3:PutObject"],
      Resource: ["arn:aws:s3:::serve-analyze-data-*/input/*"],
    },
    {
      Effect: "Allow",
      Action: ["s3:*"],
      Resource: [
        "arn:aws:s3:::meeting-pipeline-dev",
        "arn:aws:s3:::meeting-pipeline-dev/*",
      ],
    },
  ],
};

// The whole grant for an engineer working in the workbench account. Unlike
// every other set here it carries no managed policies, so this document is
// the entire session: no `ReadOnlyAccess`, no S3, and no Bedrock model invoke
// (the one `bedrock-agentcore` action below is the AWS-managed web-search tool,
// which invokes no model).
//
// Why a new set rather than assigning `engineerAccess` to the second account.
// That set already grants `bedrock:*`, so it would work on day one, but it
// also carries `AmazonS3FullAccess` and `ReadOnlyAccess` and two
// tag-conditioned `Action: ["*"]` statements. Provisioning that into the
// workbench account concedes the thing the account boundary exists to make
// true, which is that a coding agent's credentials cannot reach restricted
// data. The account is empty today, so the grant would be harmless today and
// wrong the first time anything lands there.
//
// This was `bedrock:*` until 2026-09-22. The reasoning for that is worth
// keeping, because part of it still holds: an enumerated action list goes
// stale as the inner loop picks up new Bedrock features, and the failure mode
// is an engineer blocked mid-task by an AccessDenied on something like
// `bedrock:ListInferenceProfiles`. That is why the reads below stay wide.
//
// Two things changed. `bedrock:*` covers
// `CreateProvisionedModelThroughput`, `CreateCustomModel` and the
// model-import jobs, so a prompt-injected agent could spend real money in an
// account whose budgets are step 13 and not yet in place. And Bedrock enables
// every foundation model by default, subscribing in the background on first
// invocation, so there is no account-level allowlist underneath this. AWS's
// own guidance is explicit that blocking model access means a Deny or a
// scoped Allow on `bedrock:InvokeModel` at the account or organization level,
// not withholding a subscription.
//
// **Invoke is gone as of this change, and that is the end of a sequence.** The
// statement that used to sit here allowed the four invoke actions against the
// model list from `utils/bedrock-models.ts`. It was the sandbox's direct
// Bedrock path: a `pi` in a container called Bedrock as the engineer, with the
// engineer's SSO session. The gateway replaced that path for cost attribution
// and for revocation (`docs/bifrost-virtual-keys.md`), `gp-pi` retired its
// built-in `amazon-bedrock` provider, and this PR closes the last door by
// taking the grant away rather than by asking people not to use it. What is
// left for an engineer is the reads below, the one AWS-managed tool action
// (web search), and the mint function's URL.
//
// **Why a Deny as well as the absence of an Allow.** Absence is what actually
// refuses the call: with no statement allowing `bedrock:InvokeModel`, the
// request is denied by default, and that is sufficient. It is the durability
// argument that earns the Deny a place, not the refusal: an explicit Deny keeps
// holding if a later edit adds a broad grant to this document, and the
// tag-conditioned `Action: ["*"]` shape in `engineerAccess` is exactly that
// pattern — this set is one copy-paste from it. `AdministratorAccess` is
// deliberately unaffected: break-glass is how a person reaches Bedrock
// directly now, and it is a separate permission set.
//
// What it does *not* buy is a better error message. An AccessDenied from an
// explicit Deny names the action and the resource, which is the shape a missing
// model agreement also produces; the two are told apart by which action is
// named, not by the wording. Worth saying because "the Deny makes the failure
// legible" is the intuitive claim and it is only half true.
//
// The five actions rather than `bedrock:Invoke*`: there is no wildcard verb on
// the foundation-model service, and enumerating keeps the deny from silently
// covering a read somebody adds later. They are the whole invoke family as of
// this change — the two `InvokeModel` forms, the bidirectional stream the
// speech models use, and the two `Converse` forms — so a broad grant added
// later cannot slip past the durability argument above on the one variant this
// list missed. `bedrock-mantle` and `bedrock-websearch` are left alone because
// nothing here allows them either, so they are already refused, and a deny
// naming them would be a guess about their action vocabularies. The web-search
// grant below is the one action this set allows in `bedrock-agentcore`, and the
// prefix stays out of the Deny for the same reason: a deny over the prefix
// would be a guess about the rest of its vocabulary, and this Deny is about
// invoking models, which a web search is not.
//
// Deliberately no `aws-marketplace` permissions anywhere in this set. Those
// are what Bedrock needs to auto-subscribe on first use, and withholding them
// is what stops an agent pulling in a model nobody chose. The cost is that
// somebody has to subscribe out of band, which is what step 11's script does
// with an admin role; once a model is subscribed, invoking it needs no
// marketplace permission at all.
//
// It keeps the `adminReservedActions` denies, since `guardrails` defaults to
// true. Those cover organization and identity actions, none of which are
// Bedrock, so nothing here collides with them.
//
// **What this set must not grow back.** There is no `sts:AssumeRole` here, and
// that is load-bearing rather than incidental: the gateway's task role
// (`bifrost-task`) trusts only `ecs-tasks.amazonaws.com`, so an engineer
// holding this session cannot assume its way back into a Bedrock invoke.
// Removing the group grant without that check would have been cosmetic, which
// is why `deploy/identity-center-workbench.test.ts` asserts both halves:
// no invoke action here, and no assume grant that reaches the task role.
export const workbenchAccess: PolicyDocument = {
  Version: "2012-10-17",
  Statement: [
    {
      Sid: "DenyDirectBedrockInvoke",
      Effect: "Deny",
      Action: [
        "bedrock:Converse",
        "bedrock:ConverseStream",
        "bedrock:InvokeModel",
        "bedrock:InvokeModelWithBidirectionalStream",
        "bedrock:InvokeModelWithResponseStream",
      ],
      Resource: "*",
    },
    // Reads, wide on purpose, per the note above. These enumerate and
    // describe; none of them changes anything, costs anything beyond the
    // request itself, or invokes a model. Keeping them wide is what stops a
    // narrowed policy from reintroducing the mid-task AccessDenied the
    // previous version avoided.
    {
      Sid: "ReadBedrockCatalogAndState",
      Effect: "Allow",
      Action: ["bedrock:Get*", "bedrock:List*"],
      Resource: "*",
    },
    // Read-only, and read-only on purpose: this is for an engineer answering
    // "why is my agent slow" or "what did that invocation cost", not for
    // managing alarms. Bedrock's model invocation logging writes to CloudWatch
    // Logs, so the logs half is what makes a failed invocation debuggable
    // rather than opaque.
    //
    // TRIPWIRE, added with step 17. `Resource: "*"` here means any engineer
    // can read any log group in the workbench account, and that is safe only
    // because model invocation logging is configured with every
    // `*DataDeliveryEnabled` flag false in `deploy-workbench/index.ts`. The
    // group therefore holds identity ARNs and token counts, which engineers
    // seeing about each other is harmless.
    //
    // Turning any of those flags on puts prompt and completion bodies in that
    // group, which for a coding agent means repository contents, readable by
    // everyone with this permission set. If you are here because you enabled
    // one, scope this statement to exclude
    // `/aws/bedrock/modelinvocations` in the same change, not afterwards.
    //
    // `cloudwatch:GenerateQuery` backs the natural-language query generator
    // in the Logs Insights and Metrics Insights consoles. It only turns a
    // prompt into query text and reads no log or metric data itself; running
    // the result still goes through `logs:StartQuery` and `cloudwatch:Get*`.
    // It sits under the `cloudwatch` prefix even for Logs Insights, and
    // matches none of the wildcards above, hence the explicit entry.
    {
      Sid: "ReadCloudWatchMetricsAndLogs",
      Effect: "Allow",
      Action: [
        "cloudwatch:Describe*",
        "cloudwatch:GenerateQuery",
        "cloudwatch:Get*",
        "cloudwatch:List*",
        "logs:Describe*",
        "logs:FilterLogEvents",
        "logs:Get*",
        "logs:List*",
        "logs:StartQuery",
        "logs:StopQuery",
      ],
      Resource: "*",
    },
    // Brave Search, for `gp-pi`'s always-on `web_search` tool. One secret and
    // one read-only action, and the only secretsmanager or ssm permission this
    // set has. The container reads it with the same SSO session that mints its
    // gateway key, so there is no second credential to distribute.
    //
    // The suffix is wildcarded rather than named because the secret is created
    // outside Pulumi, and the grant lives in a different stack from the secret,
    // so there is no Output to read. That also survives a delete-and-recreate
    // rotation. The name is a seam with `gp-websearch.ts` in the `gp-pi` repo:
    // renaming it on either side without the other is an AccessDenied at the
    // first search, not a load-time error. Recorded in
    // `docs/workbench-account.md`.
    //
    // Worth reading twice: this is the first thing in this account that is
    // worth reading at all, which the account was designed not to hold. It is
    // shared by every engineer's sandbox, so a prompt-injected agent can take
    // it. The scope is one secret and one read; the key is
    // revocable in Brave, and it is dedicated to `gp-pi` rather than the key
    // the product uses.
    //
    // Kept, deliberately, after the tool's move to AgentCore web search below.
    // `gp-pi` is not the only consumer of this key, so retiring the tool's use
    // of it does not retire the key, and the migration is additive in both
    // directions: this read stays whatever the tool ends up calling.
    {
      Sid: "ReadBraveSearchKey",
      Effect: "Allow",
      Action: ["secretsmanager:GetSecretValue"],
      Resource: `arn:aws:secretsmanager:us-west-2:${WORKBENCH_ACCOUNT_ID}:secret:gp-pi/brave-search-??????`,
    },
    // The AWS-managed AgentCore web search tool, which `gp-pi`'s `web_search`
    // tool moves onto from Brave. A search on that tool is a service call, so
    // the secret read above does not cover it, and it is a Bedrock-family
    // service, so it needs naming here rather than falling out of the catalog
    // reads.
    //
    // Not a model invoke, and `DenyDirectBedrockInvoke` above does not reach
    // it: that Deny names the five foundation-model invoke actions. This is one
    // action on one AWS-owned tool ARN, and the only `bedrock-agentcore` action
    // in the set; `agentCoreWebSearch` carries why the ARN's account field is
    // the literal `aws` and why the grant is not a wildcard over the service.
    //
    // Additive rather than a replacement. `ReadBraveSearchKey` stays: the
    // migration retires the tool's use of that key, not the key itself, and
    // nothing about this grant depends on the Brave path disappearing.
    agentCoreWebSearch,
    // The Bifrost virtual-key mint function, and only the Function URL path to
    // it. Step 4 of `docs/bifrost-virtual-keys.md`, and the one statement in
    // this document that needs a human's sign-off because it is a change to
    // who may mint a credential.
    //
    // What a `WorkbenchAccess` holder gains is exactly this: the ability to
    // call one Function URL, which mints only the caller's own key. The
    // function reads the caller's identity from the SigV4-verified
    // `requestContext.authorizer.iam.userArn`, ignores any email in the body,
    // and refuses a caller whose ARN is not an
    // `AWSReservedSSO_WorkbenchAccess_*` role in the workbench account. Being
    // able to call it is already the membership proof, and the function
    // re-checks live `Engineers` membership on every call. Nothing else in the
    // account becomes reachable: no other function, no invoke of this function
    // that bypasses the URL.
    //
    // Two statements rather than one because the conditions differ, and two
    // actions rather than one because AWS requires both from a function URL's
    // caller since October 2025 ("Control access to Lambda function URLs").
    //
    // The conditions are the whole boundary, not decoration:
    //
    // - `lambda:FunctionUrlAuthType: AWS_IAM` keeps the grant from reaching a
    //   URL configured with `NONE`, where anyone at all could call it and the
    //   caller's identity would not be there to check.
    // - `lambda:InvokedViaFunctionUrl: true` is what stops the
    //   `lambda:InvokeFunction` half from also opening direct `Invoke`. Direct
    //   `Invoke` delivers only the payload, so the function could not see who
    //   called it and could not honour "your own key only" — it would be a
    //   call that can mint a key named as somebody else. That is why there is
    //   deliberately no bare `lambda:InvokeFunction` on this ARN, and
    //   `deploy/identity-center-workbench-vk-mint.test.ts` fails if one is
    //   ever added beside these.
    //
    // A function URL is public by design and refused without a credential, the
    // same shape the gateway's own inference endpoint chose: reachable from
    // anywhere a harness runs, and anonymous requests get nothing.
    {
      Sid: "InvokeBifrostVkMintFunctionUrl",
      Effect: "Allow",
      Action: ["lambda:InvokeFunctionUrl"],
      Resource: BIFROST_VK_MINT_FUNCTION_ARN,
      Condition: {
        StringEquals: {
          "lambda:FunctionUrlAuthType": "AWS_IAM",
        },
      },
    },
    {
      Sid: "InvokeBifrostVkMintViaFunctionUrl",
      Effect: "Allow",
      // `Bool` rather than `StringEquals`: `InvokedViaFunctionUrl` is a
      // boolean condition key, and a string comparison against it matches
      // nothing.
      Action: ["lambda:InvokeFunction"],
      Resource: BIFROST_VK_MINT_FUNCTION_ARN,
      Condition: {
        Bool: {
          "lambda:InvokedViaFunctionUrl": "true",
        },
      },
    },
  ],
};

// ---------------------------------------------------------------------------
// Actions reserved for the AdministratorAccess permission set, denied to every
// other one.
//
// Why a Deny rather than just not granting these. `engineerAccess` grants
// `Action: ["*"]` twice, gated only on Environment tags, so any action that
// accepts a request tag is reachable by tagging the request `dev`. That is how
// `organizations:CreateAccount` ended up available to the Engineers group, and
// closing that is the reason this document exists. A Deny is evaluated before
// every Allow and cannot be satisfied around with a condition, so it keeps
// holding as those Allow statements drift.
//
// Composed into each permission set's inline policy rather than attached as
// its own AWS policy. A permission set accepts exactly one inline policy, and
// the customer-managed alternative is referenced by name rather than ARN, so
// it would have to exist in every account a set is provisioned to. That breaks
// the moment the workbench account arrives.
//
// Scope, so this is not mistaken for more than it is: it constrains sessions
// taken through the permission sets it is applied to, and nothing else. It
// does not touch IAM roles or users in the account. The account-wide version
// of this control is an SCP, and SCPs have no effect on the organization's
// management account, which is where all of these sets except the workbench
// one are assigned. The workbench account is a member account, so step 9 of
// docs/workbench-account.md can put an SCP over it; this document is still
// what constrains the sessions themselves.
//
// Verified against AWS's machine-readable service reference rather than
// guessed, so the verb lists match the services' real action names.
export const adminReservedActions: PolicyDocument = {
  Version: "2012-10-17",
  Statement: [
    // Writes only. Denying `organizations:*` would also remove the org reads
    // ReadOnlyAccess grants, which cost nothing to keep.
    {
      Sid: "DenyOrganizationWrites",
      Effect: "Deny",
      Action: [
        "organizations:Accept*",
        "organizations:Attach*",
        "organizations:Cancel*",
        "organizations:Close*",
        "organizations:Create*",
        "organizations:Decline*",
        "organizations:Delete*",
        "organizations:Deregister*",
        "organizations:Detach*",
        "organizations:Disable*",
        "organizations:Enable*",
        "organizations:Invite*",
        "organizations:Leave*",
        "organizations:Move*",
        "organizations:Put*",
        "organizations:Register*",
        "organizations:Remove*",
        "organizations:Tag*",
        "organizations:Terminate*",
        "organizations:Untag*",
        "organizations:Update*",
      ],
      Resource: "*",
    },
    // Identity Center administration, across all four of its namespaces.
    //
    // `sso-directory` is the one that is easy to miss, and leaving it out
    // would have made the rest of this statement close to pointless: it
    // carries its own CreateUser, DeleteUser, CreateGroup, AddMemberToGroup
    // and UpdatePassword, so the same directory mutations identitystore
    // exposes are reachable through a second prefix. Raised by Bugbot on the
    // PR that added this.
    //
    // CI manages permission sets through github-actions-pulumi-deploy, which
    // is an IAM role rather than a permission set, so none of this reaches it.
    // Sign-in and MFA enrolment are unaffected too: those happen in the
    // Identity Center portal, against the portal session, before any
    // permission set role exists to carry this policy. What is denied here is
    // calling the directory APIs as an assumed role in the account, which is
    // the thing worth reserving.
    //
    // `sso-oauth` is deliberately absent. Its three actions
    // (CreateTokenWithIAM, IntrospectTokenWithIAM, RevokeTokenWithIAM) are
    // runtime token exchange for identity-aware applications, not directory
    // administration, and denying them would break trusted identity
    // propagation for anything that adopts it later.
    {
      Sid: "DenyIdentityCenterWrites",
      Effect: "Deny",
      Action: [
        "sso:Add*",
        "sso:Associate*",
        "sso:Attach*",
        "sso:Create*",
        "sso:Delete*",
        "sso:Detach*",
        "sso:Disassociate*",
        "sso:Import*",
        "sso:Provision*",
        "sso:Put*",
        "sso:Remove*",
        "sso:Start*",
        "sso:Tag*",
        "sso:Untag*",
        "sso:Update*",
        "identitystore:Add*",
        "identitystore:Create*",
        "identitystore:Delete*",
        "identitystore:Remove*",
        "identitystore:Reserve*",
        "identitystore:Update*",
        "sso-directory:Add*",
        "sso-directory:Complete*",
        "sso-directory:Create*",
        "sso-directory:Delete*",
        "sso-directory:Disable*",
        "sso-directory:Enable*",
        "sso-directory:Import*",
        "sso-directory:Remove*",
        "sso-directory:Start*",
        "sso-directory:Update*",
        // VerifyEmail flips a directory user's email-verified state, which is
        // the same mutation class as the rest of this list. It was missed the
        // first time because the verb lists were built by filtering action
        // names on their prefix, and `Verify` reads as a query. Raised in
        // review. `VerifyEmail` is the only Verify action this namespace has
        // today; the wildcard is for consistency with the entries around it.
        "sso-directory:Verify*",
        // Named rather than wildcarded: identitystore-auth:Batch* would also
        // catch BatchGetSession, which is a read.
        "identitystore-auth:BatchDeleteSession",
      ],
      Resource: "*",
    },
    // Account-level administration. Not reachable today either — none of
    // these accept a request tag, so DevResourceCreation cannot reach them —
    // but account:CloseAccount is the single most destructive action in this
    // whole document. It closes an account and starts a 90 day suspension
    // window nobody can shorten, and it is a separate namespace from
    // organizations:CloseAccount, which deploy/components/ci-roles already
    // withholds from CI on the same reasoning.
    {
      Sid: "DenyAccountAdministration",
      Effect: "Deny",
      Action: [
        "account:Accept*",
        "account:Close*",
        "account:Delete*",
        "account:Disable*",
        "account:Enable*",
        "account:Put*",
        "account:Start*",
      ],
      Resource: "*",
    },
    // IAM principal mutation. Nothing here is reachable today, because no IAM
    // action supports a resource-tag condition key and so `DevResourceOperations`
    // can never match one. That is an accident of how IAM works rather than a
    // control anyone chose, which is exactly why it should not be relied on.
    //
    // The Create verbs are spelled out instead of wildcarded for one reason:
    // `iam:Create*` would also deny `iam:CreateServiceLinkedRole`, which AWS
    // creates implicitly the first time someone uses a service, and there is no
    // way to allow it back. Deny wins, and IAM has no condition key that
    // filters on the action name.
    //
    // `iam:Pass*` is deliberately absent. Passing an existing privileged role
    // to a resource you control is a real escalation route, but denying it
    // outright breaks ordinary work like creating a Lambda or an ECS task, and
    // constraining it properly means knowing which roles are sensitive. That is
    // its own change.
    {
      Sid: "DenyIamPrincipalWrites",
      Effect: "Deny",
      Action: [
        "iam:CreateAccessKey",
        "iam:CreateAccountAlias",
        "iam:CreateDelegationRequest",
        "iam:CreateGroup",
        "iam:CreateInstanceProfile",
        "iam:CreateLoginProfile",
        "iam:CreateOpenIDConnectProvider",
        "iam:CreatePolicy",
        "iam:CreatePolicyVersion",
        "iam:CreateRole",
        "iam:CreateSAMLProvider",
        "iam:CreateServiceSpecificCredential",
        "iam:CreateUser",
        "iam:CreateVirtualMFADevice",
        "iam:Accept*",
        "iam:Add*",
        "iam:Associate*",
        "iam:Attach*",
        "iam:Change*",
        "iam:Deactivate*",
        "iam:Delete*",
        "iam:Detach*",
        "iam:Disable*",
        "iam:Enable*",
        "iam:Put*",
        "iam:Reject*",
        "iam:Remove*",
        "iam:Reset*",
        "iam:Resync*",
        "iam:Send*",
        "iam:Set*",
        "iam:Tag*",
        "iam:Untag*",
        "iam:Update*",
        "iam:Upload*",
      ],
      Resource: "*",
    },
  ],
};
