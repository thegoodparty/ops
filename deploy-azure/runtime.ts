import * as pulumi from "@pulumi/pulumi";
import * as azure from "@pulumi/azure-native";
import * as azuread from "@pulumi/azuread";

/**
 * Bifrost's own identity: the app registration, its service principal, and the
 * one role the service principal holds on the Foundry account.
 *
 * Step 4c of [`docs/foundry-backup-provider.md`](../docs/foundry-backup-provider.md).
 * §7.1 item 14 used to make this a portal act and it is not one: "IaC is
 * significantly less useful if manual steps are required." What stays manual is
 * the *secret*, and the split is §7.1's, not this file's:
 *
 * - the app registration, its service principal and the role assignment are
 *   declared here, because a rebuild should reproduce the identity and Azure
 *   drift should correct to it;
 * - the client secret is **not** declared here, and must not be. A credential
 *   the stack creates is a credential in `organization/azure/main`'s state
 *   file, and §7.1 item 9 gives the preview service principal `Reader` on
 *   `rg-foundry` plus a read of the `azure` state prefix. State readability
 *   must not become secret readability (§7.2, §7.3).
 *
 * ## Why this needs `@pulumi/azuread` at all
 *
 * `@pulumi/azure-native` is the ARM API and only the ARM API — its README says
 * so: "This provider uses the Azure Resource Manager REST API directly and
 * therefore provides full access to the ARM API." An app registration and its
 * service principal are **Microsoft Graph** objects, not ARM resources: Entra's
 * own "Application and service principal objects" page describes them as
 * directory objects, created with `POST /applications` and
 * `POST /servicePrincipals`. There is no ARM resource type to create one, so
 * the ARM provider cannot, and this module uses the directory provider for the
 * two directory objects and `azure-native` for the role assignment, which is
 * ARM.
 *
 * ## Why there is no credential material here, and one option that says so
 *
 * Nothing below sets `password`: that block is the resource's one way to mint a
 * client secret, and a secret it mints is a secret in state. The engineer mints
 * it in Entra (§7.2) — the app registration is a Pulumi resource, the secret on
 * it is not.
 *
 * `ignoreChanges: ["password"]` is what keeps that arrangement from being
 * undone by an apply. The block is not configured, so a plain program would
 * plan to *remove* a credential the portal minted, and an apply that silently
 * deletes the runtime credential is an outage with no deploy to blame — the
 * same failure shape §7.3 describes for a rotation nobody restarted. Ignoring
 * the property means the credential is not Pulumi's to observe, and a second
 * one added during a rotation does not make an apply want to remove it either.
 * Everything else on the object (`displayName`, `signInAudience`, `owners`) is
 * declared and *should* converge, which is why the ignore list is one property
 * long.
 *
 * The equivalent property on the Graph object is the `passwordCredentials`
 * collection. The resource's input is the single `password` block that writes
 * to it, so the ignore path is the resource's property name, not Graph's.
 */

/**
 * **Foundry User**, by role definition id rather than name.
 *
 * This was `Cognitive Services OpenAI User` when the module was first written,
 * and that role is the narrowest built-in that can make an inference call
 * against one account. It is the wrong grant for this account, and the reason
 * is structural rather than a matter of degree: every one of its data actions
 * is `Microsoft.CognitiveServices/accounts/OpenAI/...`, so it reaches the
 * **OpenAI surface only**. Microsoft's own Foundry Entra ID page says it in as
 * many words — "Cognitive Services OpenAI User grants only access to OpenAI
 * models". `foundry.ts` creates the account as a Foundry resource
 * (`kind: "AIServices"`, §5.0) so that §5.2's Grok and DeepSeek rows can be
 * deployed onto it, and an identity that can only call the OpenAI surface would
 * make those deployments unreachable the day they exist.
 *
 * **Foundry User** (`53ca6127-db72-4b80-b1b0-d745d6d5456d`, verified against
 * the built-in-roles page for AI + machine learning, read 2026-12-10) carries
 * `dataActions: ["Microsoft.CognitiveServices/*"]` and `notDataActions: []`:
 * one grant for every model family the account serves, present and future, and
 * it is a strict superset of the OpenAI-only role on the data plane.
 *
 * **Two differences are real rather than a relabelling**, recorded here so the
 * next reviewer does not have to find them:
 *
 * - it carries `Microsoft.CognitiveServices/accounts/listkeys/action`, which
 *   `Cognitive Services OpenAI User` does not. That is **latent, not live**: the
 *   account is created with `disableLocalAuth: true` (§2), so a key does not
 *   authenticate and the action buys nothing today. **If anybody flips local
 *   auth back on, this grant becomes key access** — that is the sentence to
 *   remember at the time, and it is why the flag and this role are read
 *   together;
 * - it has no `notDataActions`, so it permits
 *   `Microsoft.CognitiveServices/accounts/OpenAI/stored-completions/read`,
 *   which the OpenAI-only role explicitly denies. That is the one action where
 *   "superset" is a genuinely new capability rather than a wider label.
 *
 * **Neither of those is an escalation of what the identity may do to the
 * resource.** Control-plane-wise every Microsoft.CognitiveServices action it
 * holds ends in `/read`, so there are no writes, and it cannot assign a role —
 * the runtime identity still cannot create, delete or grant anything.
 *
 * Granting both roles would add nothing: ARM unions assignments, and the union
 * lands on `Microsoft.CognitiveServices/*` either way. There is one grant, and
 * it is this one.
 *
 * By id for the same reason `foundryOwnerRoleId` is: roles get renamed, ids do
 * not (`Foundry User` was `Azure AI User`), and a lookup by name is the thing
 * that breaks in a rename rollout.
 */
export const FOUNDRY_USER_ROLE_GUID =
  "53ca6127-db72-4b80-b1b0-d745d6d5456d";

/**
 * The role definition id, in **subscription scope**.
 *
 * Same correction that `foundryOwnerRoleId` carries, and the same reason: a
 * built-in assignment is stored subscription-scoped, `/subscriptions/<sub>/…`,
 * while the tenant-root form `/providers/Microsoft.Authorization/…` never
 * matches what Azure reads back. `roleDefinitionId` is not an updatable property
 * of a role assignment, so the mismatch would turn every later apply into a
 * delete-and-create of a grant rather than a no-op.
 */
export const foundryUserRoleId = (subscriptionId: pulumi.Input<string>) =>
  pulumi.interpolate`/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${FOUNDRY_USER_ROLE_GUID}`;

/**
 * The app registration's display name.
 *
 * Named for the account it calls and the gateway that calls it, because this
 * string is what somebody reads in Entra's sign-in log at 3am. §7.2 reason 3 is
 * exactly that: token-based calls appear in the sign-in log with an app id, and
 * the id is only useful if the name beside it says which thing it is.
 *
 * Stack config with a default rather than a bare constant, like everything else
 * in this project. Renaming it is not a rename of anything else — the app's
 * client id is what Bifrost holds, not its name — which is why it is a config
 * value and not a constant with a comment about renames.
 */
export const RUNTIME_APP_NAME_CONFIG_KEY = "runtimeAppName";

/** The default for `RUNTIME_APP_NAME_CONFIG_KEY`. */
export const RUNTIME_APP_NAME_DEFAULT = "goodparty-foundry-bifrost";

export type RuntimeIdentityArgs = {
  /**
   * The subscription the role assignment is written in.
   *
   * Needed for the role definition id's scope (`foundry.ts` explains why the
   * subscription-scoped form is the only one that reads back), and for nothing
   * else: the directory objects are tenant-scoped, not subscription-scoped.
   */
  subscriptionId: pulumi.Input<string>;
  /**
   * The Foundry account's ARM id, which is the scope of the role assignment.
   *
   * The account, not the resource group: §7.1 item 14 scopes this grant to "the
   * account", and the narrower scope is also the true one — the runtime
   * identity has no business reading a sibling resource in `rg-foundry`.
   */
  accountId: pulumi.Input<string>;
  /** The app registration's display name. See `RUNTIME_APP_NAME_CONFIG_KEY`. */
  appDisplayName: string;
};

/**
 * Creates the runtime identity and its one grant.
 *
 * Returns the app and the service principal for `index.ts`'s outputs, and the
 * role assignment so an operator can see in `pulumi stack output` that the
 * grant is a managed resource rather than a runbook's.
 */
export const createRuntimeIdentity = ({
  subscriptionId,
  accountId,
  appDisplayName,
}: RuntimeIdentityArgs) => {
  /**
   * The identity running this apply.
   *
   * A data source, not a `get` on a resource this project does not own: the
   * directory provider's own "client config" function reads the principal it
   * authenticated as and needs no permission of its own. It supplies two
   * things — the tenant id for the outputs, and the object id that has to be an
   * owner of both directory objects below.
   *
   * **Why ownership is declared rather than left to the create call.** The
   * deploy service principal holds `Application.ReadWrite.OwnedBy` (§7.1) and
   * nothing wider, and that permission only reaches objects the caller owns. The
   * provider's own documentation states the requirement for each resource: for
   * `Application`, "the principal being used to run Terraform is included in the
   * `owners` property"; for `ServicePrincipal`, the principal "must be an owner
   * of *both* the linked application registration, *and* the service principal
   * being managed". The create call puts the caller in the owner list for that
   * one request, but an object with no declared owner is an object the next
   * apply may not be allowed to read — so the owner is declared, and drift on
   * it is corrected rather than tolerated.
   */
  const current = azuread.getClientConfigOutput();

  /**
   * The app registration.
   *
   * No `password` block: see the header. `ignoreChanges` is on that one
   * property, and the resource options object is where it has to be — a
   * bridged provider reads it from `ResourceOptions`, not from the args.
   *
   * `preventDuplicateNames` is on because the failure it prevents is silent.
   * Without it, an existing registration with the same display name is adopted
   * — so a second, unrelated app created by hand in the portal would be
   * *managed* by this stack on its next apply, including its role assignment.
   * With it, that collision is a failed apply that names the duplicate.
   *
   * `signInAudience: AzureADMyOrg` is single-tenant. This is an identity for one
   * gateway in one tenant; a multi-tenant registration would let it be consented
   * elsewhere and is a strictly wider object than anything here needs.
   */
  const application = new azuread.Application(
    "foundryRuntimeApp",
    {
      displayName: appDisplayName,
      description:
        "Bifrost's Foundry backup provider. Declared in ops deploy-azure/; the client secret is minted by hand and is deliberately not in Pulumi state.",
      signInAudience: "AzureADMyOrg",
      preventDuplicateNames: true,
      owners: [current.objectId],
    },
    { ignoreChanges: ["password"] },
  );

  /**
   * The service principal, which is what a role assignment names.
   *
   * An app registration has no rights of its own — the enterprise application
   * (the service principal) is the security principal Azure RBAC assigns to, and
   * `objectId` below is the value `az role assignment` calls the principal id.
   * That difference is the one §7.1's bootstrap command warns about: the app
   * registration's object id and the service principal's are different objects,
   * and the assignment needs the second.
   */
  const servicePrincipal = new azuread.ServicePrincipal(
    "foundryRuntimeServicePrincipal",
    {
      clientId: application.clientId,
      // Required by `Application.ReadWrite.OwnedBy`, which must own the
      // service principal as well as the app. See `current` above.
      owners: [current.objectId],
    },
  );

  /**
   * `Foundry User`, for the service principal, on the account.
   *
   * `FOUNDRY_USER_ROLE_GUID` is why this role and not the OpenAI-only one: one
   * grant for every model family the account can serve, rather than a grant
   * that would make §5.2's non-OpenAI deployments unreachable. It is one
   * decision, recorded there rather than restated here.
   *
   * ARM, so it is `azure-native`'s rather than the directory provider's: a role
   * assignment is a `Microsoft.Authorization/roleAssignments` resource and has
   * nothing to do with Graph.
   *
   * **The pipeline needs a grant to write it, and that grant is a human
   * bootstrap.** The deploy SP's `Role Based Access Control Administrator` at
   * `rg-foundry` is ABAC-conditioned to two role definitions — Foundry Owner
   * (§5.0) and this one — and to service-principal recipients. **The set stays
   * two GUIDs:** this changed which second GUID it admits, not how many, and it
   * costs no extra bootstrap because §7.1's widening had not been run when the
   * role changed — the condition is created once with the right pair rather
   * than replaced a second time. Without it the apply fails closed with
   * `AuthorizationFailed` on `roleAssignments/write`; §7.1 has the command and
   * step 4c has it as a pre-merge item.
   */
  const foundryUserRoleAssignment = new azure.authorization.RoleAssignment(
    "foundryRuntimeFoundryUserRoleAssignment",
    {
      principalId: servicePrincipal.objectId,
      principalType: "ServicePrincipal",
      // Subscription-scoped: see `foundryUserRoleId`.
      roleDefinitionId: foundryUserRoleId(subscriptionId),
      // The account's ARM id, assembled by the caller from values the stack
      // already has rather than read with a `get`. §7.1 item 14's scope.
      scope: accountId,
    },
  );

  return {
    application,
    servicePrincipal,
    roleAssignment: foundryUserRoleAssignment,
    /**
     * The tenant the app lives in.
     *
     * The provider's own view of it, rather than the optional
     * `azure-native:tenantId` config: this is the directory the objects above
     * were actually written to, which is the value Bifrost needs, and it is
     * available even on a run that wired no tenant id into stack config.
     */
    tenantId: current.tenantId,
  };
};
