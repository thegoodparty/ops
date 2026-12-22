/**
 * The mint's decisions, with no AWS SDK and no `fetch` in them.
 *
 * Step 3 of `docs/bifrost-virtual-keys.md`; decisions 1, 2 and 4. The handler
 * (`vk-mint-handler.ts`) is the adapter layer — it reads the caller out of the
 * Function URL event, assumes the reader role, reads the two governance
 * documents and the setup token, and speaks HTTP to Bifrost. Everything a test
 * can usefully disagree with lives here, so the idempotency rules are checked
 * without mocking an SDK:
 *
 * - **The caller is the verified ARN and nothing else** (decision 2). The
 *   session name is the email; the request body is never read. The role must be
 *   an `AWSReservedSSO_WorkbenchAccess_*` role in the workbench account,
 *   because any other role in the account can choose its own session name.
 * - **Membership is checked on every call** (decision 1): the email is resolved
 *   to a user id and intersected with the `Engineers` group's members. Not a
 *   member is a `403`; a directory read that fails is a `503`. Neither mints.
 * - **The search API is a case-insensitive substring**, so a result set is
 *   filtered for the exact name here. `search=jeff@goodparty.org` also returns
 *   `xjeff@goodparty.org`, and handing back the wrong person's key would be the
 *   one failure this design must not have.
 * - **Names are unique, so idempotency survives a race** (decision 4): a losing
 *   create is a `409`, and the loser re-reads and returns the winner's key.
 * - **An inactive key keeps its name**, so a returning member is a reactivation
 *   in one `PUT` that also clears the janitor's deletion timer: `expires_at`
 *   empty and `delete_after_expire` null. An expiry in the past rejects a key
 *   whatever `is_active` says, and the deletion would take the spend history
 *   the reactivation exists to keep.
 * - **A created key starts converged** (step 5 of `docs/bifrost-reconciler.md`).
 *   The governance the key is created with is `governanceDesiredState` from
 *   `governance-desired-state.ts` — the same function the reconciler converges
 *   existing keys to — so the first tick after a mint finds nothing to change.
 *   This module holds no copy of the merge, the narrowing or the body: a second
 *   transcription that happens to agree today is the defect the step exists to
 *   prevent, and the way it fails is a key that is rewritten on every tick after
 *   a mint.
 */

import { WORKBENCH_ACCOUNT_ID } from "../../utils/accounts";
import {
  policyGovernanceBody,
  type InferencePolicy,
} from "./inference-identities";
import { isEmailShaped } from "./key-name";
import {
  governanceBody,
  governanceDesiredState,
  type GovernanceOverrides,
  type GovernanceTemplate,
} from "./governance-desired-state";
import type {
  ObservedBudget,
  ObservedGovernance,
} from "./vk-governance-observed";

/**
 * The Identity Center group that decides who may hold a key (decision 1). It
 * is the group whose members hold `WorkbenchAccess` in the workbench account
 * and the one `engineering@goodparty.org` is mirrored into every fifteen
 * minutes.
 *
 * A literal because `deploy/components/identity-center.ts` does not export its
 * group map — `deploy/components/bifrost-vk-reader.ts` carries the same id in
 * its policy literal for the same reason, and
 * `deploy-workbench/bifrost-vk-mint.test.ts` reads that file so the two cannot
 * drift silently.
 */
export const ENGINEERS_GROUP_ID = "383193a0-7001-70d9-a321-ffe6d8af7378";

/** The SSO role prefix a caller's ARN must name, in the workbench account. */
export const WORKBENCH_ACCESS_ROLE_PREFIX = "AWSReservedSSO_WorkbenchAccess_";

/** One page of the gateway's list response, as far as the mint reads it. */
export type VirtualKey = {
  id: string;
  name: string;
  /**
   * The plaintext secret. `TableVirtualKey.MarshalJSON` at `transports/v2.3.0`
   * emits the resolved value, which is what lets the mint return an existing
   * key without keeping a copy anywhere (decision 4).
   */
  value?: string | null;
  is_active?: boolean | null;
  /** RFC3339, or empty/absent for "no expiry". */
  expires_at?: string | null;
  delete_after_expire?: boolean | null;
  description?: string | null;
} & ObservedGovernance;

export type KeyPage = {
  keys: VirtualKey[];
  /** The gateway's `total_count`; absent on a response that does not carry it. */
  totalCount?: number;
};

export type KeyQuery = { search: string; limit: number; offset: number };

/**
 * The gateway, as the mint uses it. `create` throws `KeyNameConflict` on a
 * `409`, and the adapter turns every other non-2xx into a `GatewayFailure`
 * whose message carries the status and never the response body.
 */
export type VirtualKeyGateway = {
  list: (query: KeyQuery) => Promise<KeyPage>;
  create: (body: Record<string, unknown>) => Promise<VirtualKey>;
  update: (id: string, body: Record<string, unknown>) => Promise<VirtualKey>;
};

/**
 * The default key shape, read from the SSM parameter that stores the template.
 *
 * `GovernanceTemplate`, imported rather than declared again: the mint and the
 * reconciler read the same SSM document, so a field the template gains has to
 * be a field both see. The name stays because the handler and the template
 * tests use it, and because "the template" is what the create path took before
 * there was a second document.
 */
export type VirtualKeyTemplate = GovernanceTemplate;

/**
 * Why a mint did not produce a key. The status is the HTTP status the function
 * returns, so the mapping is data rather than a branch in the handler.
 */
export type MintFailureCode =
  | "not-a-member"
  | "membership-unavailable"
  | "template-unavailable"
  | "gateway-unavailable"
  | "key-not-returned"
  | "key-not-managed"
  | "identities-unavailable"
  | "invalid-token"
  | "unknown-identity"
  | "ambiguous-identity";

const FAILURE_STATUS: Record<MintFailureCode, number> = {
  "not-a-member": 403,
  // Fail closed on a directory read (decision 1): "I could not tell whether
  // this person is a member" is never "mint anyway".
  "membership-unavailable": 503,
  // A missing template or setup token is a deployment fault, not the caller's.
  "template-unavailable": 500,
  // The gateway refused or could not be reached; nothing was minted.
  "gateway-unavailable": 502,
  // The create lost a race and the winner's key could not be read back. Rare,
  // and the honest answer is that no key was returned.
  "key-not-returned": 502,
  // A key with the identity role's name exists but was not minted by this
  // path (hand-made or a person key). The mint never takes over a key it does
  // not manage.
  "key-not-managed": 409,
  // The identity document could not be read: a deployment fault.
  "identities-unavailable": 500,
  // The presented token failed verification or its claims.
  "invalid-token": 401,
  // A verified token whose (iss, sub) no role names.
  "unknown-identity": 403,
  // A verified token that matches two roles: the document no longer says
  // which policy applies, so it mints nothing.
  "ambiguous-identity": 403,
};

export class MintFailure extends Error {
  readonly status: number;

  constructor(
    readonly code: MintFailureCode,
    message: string,
  ) {
    super(message);
    this.name = "MintFailure";
    this.status = FAILURE_STATUS[code];
  }
}

/** A create that lost the unique-name race. The caller re-reads (decision 4). */
export class KeyNameConflict extends Error {
  constructor() {
    super("a virtual key with this name already exists");
    this.name = "KeyNameConflict";
  }
}

/** A gateway response that was not a `2xx`, carrying no body. */
export class GatewayFailure extends Error {
  constructor(readonly status: number) {
    super(`Bifrost answered ${status}`);
    this.name = "GatewayFailure";
  }
}

/**
 * Who is calling, as AWS verified it. `email` is the assumed-role session name
 * lowercased; `roleArn` is kept for the log line so a refusal says which role
 * was refused without saying anything about the request.
 */
export type Caller = { email: string; roleArn: string; roleName: string };

const ASSUMED_ROLE_ARN =
  /^arn:aws:sts::(\d{12}):assumed-role\/([^/]+)\/([^/]+)$/;

/**
 * Reads the caller out of a Function URL event (payload format 2.0).
 *
 * `requestContext.authorizer.iam.userArn` is data AWS vouches for; nothing in
 * the request body or headers is consulted, which is the whole point of the
 * IAM-authenticated URL (decision 2). `undefined` means "refuse": a wrong
 * account, a role that is not `WorkbenchAccess`, an ARN that is not an
 * assumed-role ARN, or no authorizer at all. Direct `lambda:Invoke` delivers no
 * authorizer, so it lands here too.
 */
export const workbenchAccessCaller = (event: unknown): Caller | undefined => {
  if (typeof event !== "object" || event === null) return undefined;
  const requestContext = (event as { requestContext?: unknown }).requestContext;
  if (typeof requestContext !== "object" || requestContext === null) {
    return undefined;
  }
  const authorizer = (requestContext as { authorizer?: unknown }).authorizer;
  if (typeof authorizer !== "object" || authorizer === null) return undefined;
  const iam = (authorizer as { iam?: unknown }).iam;
  if (typeof iam !== "object" || iam === null) return undefined;
  const userArn = (iam as { userArn?: unknown }).userArn;
  if (typeof userArn !== "string") return undefined;

  const match = ASSUMED_ROLE_ARN.exec(userArn.trim());
  if (!match) return undefined;
  const [, accountId, roleName, sessionName] = match;
  if (accountId !== WORKBENCH_ACCOUNT_ID) return undefined;
  if (!roleName.startsWith(WORKBENCH_ACCESS_ROLE_PREFIX)) return undefined;

  const email = sessionName.trim().toLowerCase();
  // A session name with whitespace or another slash is not one this deployment
  // issues; refusing it keeps a malformed ARN from becoming a key name.
  if (!email || /\s/.test(email)) return undefined;

  return { email, roleArn: userArn, roleName };
};

/**
 * The directory reads the membership check makes, already scoped to the
 * `Engineers` group by the adapter that builds it under the reader role.
 */
export type MembershipDirectory = {
  /** `GetUserId` on `emails.value`; `null` when no such user exists. */
  getUserId: (email: string) => Promise<string | null>;
  /** Every page of `ListGroupMemberships` on the group, as user ids. */
  listMemberUserIds: () => Promise<readonly string[]>;
};

/**
 * Decision 1's second half: is this email in `Engineers` right now?
 *
 * The session name proves who the caller is, not that they still belong: a
 * `WorkbenchAccess` session lasts up to 12 hours, and a session that could
 * re-mint would undo the janitor's deactivation. A resolved user that is not in
 * the member set is a `403`; a read that throws is a `503`, which is the fail-
 * closed direction. An empty group therefore admits nobody, which is the same
 * guard the janitor applies to a mass read.
 */
export const requireEngineer = async (
  directory: MembershipDirectory,
  email: string,
): Promise<string> => {
  let userId: string | null;
  try {
    userId = await directory.getUserId(email);
  } catch {
    throw new MintFailure(
      "membership-unavailable",
      "could not resolve the caller's directory user",
    );
  }
  if (!userId) {
    throw new MintFailure("not-a-member", "the caller is not in Engineers");
  }

  let members: readonly string[];
  try {
    members = await directory.listMemberUserIds();
  } catch {
    throw new MintFailure(
      "membership-unavailable",
      "could not read Engineers' memberships",
    );
  }
  if (!members.includes(userId)) {
    throw new MintFailure("not-a-member", "the caller is not in Engineers");
  }
  return userId;
};

/**
 * How many keys one page of the search asks for, and the most pages the mint
 * will walk. `search` is a substring match, so a page can hold nothing but
 * `xjeff@...`; the walk is bounded so a pathological result set fails rather
 * than looping, and 20 pages of 100 is far more than one person's own matches.
 */
export const KEY_PAGE_SIZE = 100;
export const MAX_KEY_PAGES = 20;

/** The exact-name filter. Lowercased both sides; equality, never `includes`. */
export const findExactKey = (
  keys: readonly VirtualKey[],
  email: string,
): VirtualKey | undefined =>
  keys.find((key) => key.name.trim().toLowerCase() === email);

/**
 * Walks the search result set until the exact name appears or the set is
 * exhausted. The gateway's `total_count` decides when to stop, so an exact
 * match on a later page is still found; a response without `total_count` is
 * treated as one page, which is what the observed response carried.
 */
export const listExactKey = async (
  gateway: VirtualKeyGateway,
  email: string,
): Promise<VirtualKey | undefined> => {
  let offset = 0;
  for (let page = 0; page < MAX_KEY_PAGES; page++) {
    const result = await gateway.list({
      search: email,
      limit: KEY_PAGE_SIZE,
      offset,
    });
    const match = findExactKey(result.keys, email);
    if (match) return match;

    const received = offset + result.keys.length;
    const total = result.totalCount ?? received;
    if (result.keys.length === 0 || received >= total) return undefined;
    offset = received;
  }
  throw new MintFailure(
    "gateway-unavailable",
    "the search result set did not end within the mint's page budget",
  );
};

/**
 * The reactivation `PUT` (decision 4), in full: active, no expiry, and the
 * deletion timer back to inheriting `client.delete_expired_virtual_keys`.
 *
 * One body, because the three fields are one decision. `expires_at: ""` is how
 * the update path spells "clear it", and `delete_after_expire: null` is the
 * tri-state's "back to inheriting" — omitting it would leave the janitor's
 * `true` in place, so a reactivated key would still be deleted on schedule.
 */
export const REACTIVATION_BODY = {
  is_active: true,
  expires_at: "",
  delete_after_expire: null,
} as const;

/** Whether an existing key has to be reactivated before it can be returned. */
export const needsReactivation = (key: VirtualKey): boolean =>
  key.is_active !== true ||
  (typeof key.expires_at === "string" && key.expires_at.trim() !== "");

export type MintAction = "existing" | "reactivated" | "created";

/**
 * One budget on the caller's own key, as the caller is shown it.
 *
 * `scope` is `"key"` for a key-level budget and the provider's name for an
 * entry's own (decision 18 of `docs/bifrost-reconciler.md`), because the same
 * person can carry both and they run out separately. The other fields are the
 * gateway's, copied rather than computed: what was spent, the cap, the window
 * and when it last reset. Nothing is derived here, so a field the gateway does
 * not report is absent rather than guessed.
 */
export type BudgetUsage = {
  scope: string;
  max_limit: number;
  current_usage?: number;
  reset_duration?: string;
  last_reset?: string;
};

/**
 * The caller's own spend against their own caps, returned beside the key.
 *
 * An engineer's key cannot read its own governance (the admin API sits behind
 * the setup token), so before this the only way to see a number was to hit a
 * `402`. The mint already holds the key record that carries the counters, so
 * returning them costs no call and adds no reach: it is the caller's own key,
 * read by the same request that already returns its secret.
 */
export type KeyUsage = {
  calendar_aligned?: boolean | null;
  budgets: BudgetUsage[];
};

export type MintResult = {
  key: string;
  email: string;
  action: MintAction;
  usage: KeyUsage;
};

const budgetUsage = (scope: string, budget: ObservedBudget): BudgetUsage | undefined => {
  if (typeof budget.max_limit !== "number") return undefined;
  const usage: BudgetUsage = { scope, max_limit: budget.max_limit };
  if (typeof budget.current_usage === "number") usage.current_usage = budget.current_usage;
  if (typeof budget.reset_duration === "string") usage.reset_duration = budget.reset_duration;
  if (typeof budget.last_reset === "string") usage.last_reset = budget.last_reset;
  return usage;
};

/**
 * Picks the budget rows out of a key record: the key's own, then each provider
 * entry's in the order the gateway lists them. Only the accounting fields are
 * copied, never the record, so nothing but numbers and dates leaves this
 * function (no ids, no model lists, no `value`).
 */
export const keyUsage = (key: ObservedGovernance): KeyUsage => {
  const budgets: BudgetUsage[] = [];
  for (const budget of key.budgets ?? []) {
    const row = budgetUsage("key", budget);
    if (row) budgets.push(row);
  }
  for (const config of key.provider_configs ?? []) {
    if (typeof config.provider !== "string") continue;
    for (const budget of config.budgets ?? []) {
      const row = budgetUsage(config.provider, budget);
      if (row) budgets.push(row);
    }
  }
  return {
    ...(key.calendar_aligned === undefined ? {} : { calendar_aligned: key.calendar_aligned }),
    budgets,
  };
};

/** Whether a record carries any governance to read usage from. */
const hasGovernance = (key: ObservedGovernance): boolean =>
  key.budgets !== undefined || key.provider_configs !== undefined;

const requireKeyValue = (key: VirtualKey): string => {
  const value = key.value;
  if (typeof value !== "string" || value.length === 0) {
    throw new MintFailure("key-not-returned", "the gateway returned no key value");
  }
  return value;
};
/**
 * The description an identity-minted key carries. Same `lambda-managed` prefix
 * as a person key, because the janitor's match is that prefix, with the role
 * named after it so the reconciler can tell an identity key from a person key
 * and find the role it belongs to without a second registry.
 */
export const IDENTITY_KEY_DESCRIPTION_PREFIX = "lambda-managed identity:";

export const identityKeyDescription = (roleName: string): string =>
  `${IDENTITY_KEY_DESCRIPTION_PREFIX}${roleName} key, minted from a verified token`;

/** The role an identity key belongs to, from its description, or `undefined`. */
export const identityKeyRole = (
  description: string | null | undefined,
): string | undefined => {
  if (typeof description !== "string") return undefined;
  if (!description.startsWith(IDENTITY_KEY_DESCRIPTION_PREFIX)) return undefined;
  const rest = description.slice(IDENTITY_KEY_DESCRIPTION_PREFIX.length);
  const role = rest.split(" ")[0];
  return role.length > 0 ? role : undefined;
};

export type IdentityMintResult = {
  key: string;
  keyName: string;
  role: string;
  expiresAt: string;
  action: MintAction;
  usage: KeyUsage;
};

/**
 * The identity door's mint: a role's key, created already at its policy and
 * with an expiry.
 *
 * Unlike the person path, an existing key's reactivation **sets** the expiry
 * rather than clearing it. The key's lifetime is the point of the role's ttl:
 * the caller re-mints with a fresh token before the deadline, which is the
 * refresh the design rests on. Governance is left to the reconciler once the
 * key exists, the same split the person path follows.
 */
export const mintIdentityKey = async (args: {
  gateway: VirtualKeyGateway;
  roleName: string;
  keyName: string;
  policy: InferencePolicy;
  expiresAt: string;
  /**
   * Whether the gateway deletes the key once `expires_at` passes. Set for a
   * role that derives one identity per caller (GitHub PR runs): each run's key
   * would otherwise accumulate forever in the gateway's table.
   */
  deleteOnExpire?: boolean;
}): Promise<IdentityMintResult> => {
  const { gateway, roleName, keyName, policy, expiresAt } = args;

  const settle = async (
    existing: VirtualKey,
  ): Promise<IdentityMintResult> => {
    const deleteAfterExpire =
      args.deleteOnExpire === true ? true : null;
    const role = identityKeyRole(existing.description);
    if (role === undefined) {
      throw new MintFailure(
        "key-not-managed",
        "a key with this name exists and was not minted by the identity path",
      );
    }
    if (role !== roleName) {
      throw new MintFailure(
        "key-not-managed",
        "a key with this name belongs to a different role",
      );
    }
    // Re-minting is how a caller refreshes: the expiry always moves forward,
    // and a key the janitor deactivated is reactivated in the same call.
    const reactivating = existing.is_active !== true;
    // A role that deletes on expiry keeps that flag on every re-mint: a
    // re-run or second job of the same run shares the key name, and clearing
    // the flag there would leave a key nobody ever deletes. Any other role
    // clears it, so a key the janitor marked for deletion survives a
    // reactivation (an omitted tri-state field would keep the old `true`).
    const updated = await gateway.update(existing.id, {
      is_active: true,
      expires_at: expiresAt,
      delete_after_expire: deleteAfterExpire,
    });
    const value =
      typeof updated.value === "string" && updated.value.length > 0
        ? updated.value
        : requireKeyValue(existing);
    return {
      key: value,
      keyName,
      role: roleName,
      expiresAt,
      action: reactivating ? "reactivated" : "existing",
      usage: keyUsage(hasGovernance(updated) ? updated : existing),
    };
  };

  const existing = await listExactKey(gateway, keyName);
  if (existing) return settle(existing);

  let created: VirtualKey;
  try {
    created = await gateway.create({
      ...policyGovernanceBody(policy),
      description: identityKeyDescription(roleName),
      is_active: true,
      expires_at: expiresAt,
      ...(args.deleteOnExpire === true ? { delete_after_expire: true } : {}),
      name: keyName,
    });
  } catch (error) {
    if (!(error instanceof KeyNameConflict)) throw error;
    const winner = await listExactKey(gateway, keyName);
    if (!winner) {
      throw new MintFailure(
        "key-not-returned",
        "a concurrent create won the name and the key could not be read back",
      );
    }
    return settle(winner);
  }
  return {
    key: requireKeyValue(created),
    keyName,
    role: roleName,
    expiresAt,
    action: "created",
    usage: keyUsage(created),
  };
};

/**
 * Returns an existing key, reactivating it first when it is inactive or still
 * carries an expiry. The reactivation is the same call a returning member
 * needs; it only ever runs for a caller the membership check has just admitted,
 * so a deactivated key is never a way back in for somebody who has left.
 *
 * The value comes from the `PUT` response when it carries one, and from the
 * listing otherwise. The update path at `transports/v2.3.0` returns the key it
 * re-read after the write, plaintext value included, but the fallback is here
 * because a reactivation must not turn a key the caller already holds into a
 * failure over the shape of a response: the value does not change on
 * reactivation, and the listing that found the key already has it.
 */
const settleExisting = async (
  gateway: VirtualKeyGateway,
  email: string,
  key: VirtualKey,
): Promise<MintResult> => {
  if (!needsReactivation(key)) {
    return {
      key: requireKeyValue(key),
      email,
      action: "existing",
      usage: keyUsage(key),
    };
  }
  const updated = await gateway.update(key.id, { ...REACTIVATION_BODY });
  const value =
    typeof updated.value === "string" && updated.value.length > 0
      ? updated.value
      : requireKeyValue(key);
  // The same fallback as the value: a reactivation does not touch governance,
  // so the listing's counters are right when the `PUT` response omits them.
  const usage = keyUsage(hasGovernance(updated) ? updated : key);
  return { key: value, email, action: "reactivated", usage };
};

/**
 * The complete create body: the template's own fields, the computed governance,
 * and the name.
 *
 * `name` last, so a governance field can never shadow it. The governance half
 * comes from `governanceBody`, which is the reconciler's own body builder, so
 * what the mint sends here and what a later tick would write are the same values
 * in the same shape: the budget rows carry the two fields git owns and no id,
 * `provider_configs` is the complete set, and `calendar_aligned` is the composed
 * value.
 *
 * The template is spread first and the composed governance over it, rather than
 * the merge being `{ ...template, ...state }`: the template's
 * `provider_configs` may be a different list from the composed one (an override
 * can narrow it), and the composed `calendar_aligned` is `true` even when the
 * template forgot the field. The template's `description` and `is_active` are
 * the mint's own and survive because the composed state does not carry them
 * (`RECONCILED_FIELDS` says why).
 *
 * **No `value`.** A created key's secret is generated by the gateway
 * (`schemas.NewSecretVar(governance.GenerateVirtualKey())` in the create
 * handler) and the desired state has no credential field at all, so nothing here
 * can put one in a body (decision 7).
 */
export const createBody = (args: {
  template: VirtualKeyTemplate;
  email: string;
  overrides: GovernanceOverrides;
}): Record<string, unknown> => {
  const { state } = governanceDesiredState({
    template: args.template,
    overrides: args.overrides,
    email: args.email,
  });

  return { ...args.template, ...governanceBody(state), name: args.email };
};

/**
 * Decision 4's invariant, in one function: for every person there is at most
 * one Lambda-managed key, and calling this twice returns the same key.
 *
 * The template supplies the shape (the marker, the provider allowlists); the
 * email supplies the name; the overrides document supplies that person's
 * governance on top of the template. Nothing else in the body is read, and the
 * body the caller sent us is not one of those things.
 *
 * A key that already exists is returned as it is rather than converged: the
 * reconciler owns governance on an existing key (decision 7's split, one code
 * path that grants and one that converges), and a mint that also wrote governance
 * would be a second writer racing the five-minute tick. A key that does not
 * exist is created already converged, which is this step.
 */
export const mintVirtualKey = async (args: {
  gateway: VirtualKeyGateway;
  template: VirtualKeyTemplate;
  /**
   * The per-person overrides document. Defaulted to empty rather than required:
   * a template with no overrides is a key whose governance is the template, which
   * is most people, and a caller that has only the template is still a correct
   * mint rather than a missing-argument error.
   */
  overrides?: GovernanceOverrides;
  email: string;
}): Promise<MintResult> => {
  const { gateway, template, email } = args;
  const overrides = args.overrides ?? {};

  const existing = await listExactKey(gateway, email);
  if (existing) return settleExisting(gateway, email, existing);

  let created: VirtualKey;
  try {
    created = await gateway.create(
      createBody({ template, email, overrides }),
    );
  } catch (error) {
    if (!(error instanceof KeyNameConflict)) throw error;
    // Another call won the unique-name race. Its key is the answer; re-reading
    // is what makes the loser's create safe to have attempted.
    const winner = await listExactKey(gateway, email);
    if (!winner) {
      throw new MintFailure(
        "key-not-returned",
        "a concurrent create won the name and the key could not be read back",
      );
    }
    return settleExisting(gateway, email, winner);
  }
  return {
    key: requireKeyValue(created),
    email,
    action: "created",
    usage: keyUsage(created),
  };
};
