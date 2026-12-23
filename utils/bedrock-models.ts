import { WORKBENCH_ACCOUNT_ID } from "./accounts";

/**
 * The Bedrock models the coding sandbox may use.
 *
 * One list, imported by both the IAM policy that permits them and the script
 * that subscribes to them. Those were briefly separate lists, which is two
 * sources of truth for one decision and a way to produce an AccessDenied that
 * reads like an outage.
 *
 * Why an explicit list is the control. Bedrock enables every foundation model
 * by default, subscribing in the background on first invocation, so there is
 * no account-level allowlist to rely on. AWS's own guidance is that blocking
 * model access means IAM or SCP policy on `bedrock:InvokeModel`, not
 * withholding a subscription. So this list, expressed as resource ARNs on the
 * permission set, is what decides which models an agent can reach.
 *
 * Every entry is a `global.` cross-region inference profile, and that is a
 * decision rather than a default: the global profile is about 10% cheaper than
 * the geographic one, and the workbench account is scoped to coding traffic,
 * which carries no product or voter data. The residency reasoning, and what it
 * costs, is in `docs/bifrost-gateway.md` under "Inference residency" and in
 * `docs/workbench-account.md` under "Changing a model's inference profile".
 *
 * No `us.` geo profile is permitted any more, by any principal. The 2026-11-04
 * move to `global.` carried each entry's outgoing `us.` profile in
 * `transitionalInvokeIds` so a `gp-pi` image built before the switch would not
 * fail mid-session, and that rollover has finished: the field is gone, so the
 * policy names one profile per model. The half of that switch worth keeping in
 * mind is who held the grant. `WorkbenchAccess` — every engineer's own
 * session — used to name these models too; it does not now. Bifrost's task
 * role is the only principal that may invoke a Bedrock model, and the model
 * list is what its policy is built from. That is why this file reads as *the*
 * allowlist rather than as one of several.
 *
 * See `docs/workbench-account.md`, steps 11 and 15, and
 * `docs/bifrost-gateway.md`, "Direct Bedrock access is gone".
 */

export type BedrockModel = {
  /**
   * Base foundation-model id. This is what agreements are created against and
   * what the `foundation-model` ARN names, in every region a request can
   * route to.
   */
  id: string;
  /**
   * What the sandbox actually selects: a `global.` cross-region inference
   * profile for every entry. The bare foundation-model id is never selected,
   * and several of these models have no in-region invocation at all.
   */
  invokeId: string;
  /** True when `invokeId` is a cross-region inference profile. */
  crossRegion: boolean;
  note?: string;
};

/**
 * Where the 2026-11-04 rollover used to live, and why it is gone.
 *
 * A profile change moves `invokeId` from one profile to another on the same
 * foundation model, so unlike a model replacement there is no new `id` to add
 * and no agreement to create: only the IAM resource moves. Dropping the old
 * profile's ARN in the same change that added the new one would take access
 * away from every `gp-pi` image still selecting the old profile, which is the
 * mid-session AccessDenied the three-merge order exists to avoid. So the
 * outgoing `us.` profile stayed permitted through a `transitionalInvokeIds`
 * field on each entry until `gp-pi` shipped the switch, and this is the
 * follow-up that removes it.
 *
 * Restated here rather than deleted, because the shape comes back every time a
 * profile moves: add the new profile, list the old one somewhere, delete the
 * old one when nothing selects it. The follow-up is the step that is easy to
 * forget, and leaving a `transitionalInvokeIds` field in the type is what made
 * forgetting it silent. It is not coming back as a field: a second profile on
 * an entry is now a data-residency decision, and this account has made its
 * peace with `global.` (`docs/bifrost-gateway.md`, "Inference residency").
 */

export const WORKBENCH_MODELS: BedrockModel[] = [
  {
    // Anthropic's successor to Sonnet 5.5, launched 2026-12-21 at the same
    // $2.00 / $10.00 per 1M tokens. The model card names
    // `global.anthropic.claude-sonnet-5-6` as the Global inference ID, offers
    // `us.` and `in.` geo profiles too, and lists Global availability in
    // us-west-2. The card gives 1M context, 128K output and Marketplace
    // product prod-tte5djynnjkug.
    id: "anthropic.claude-sonnet-5-6",
    invokeId: "global.anthropic.claude-sonnet-5-6",
    crossRegion: true,
    note: "replaced claude-sonnet-5-5 on 2026-12-22; Marketplace product prod-tte5djynnjkug",
  },
  {
    // Anthropic's successor to Opus 5.5, launched 2026-12-21 at the same
    // $4.00 / $20.00 per 1M tokens. The model card names
    // `global.anthropic.claude-opus-5-6` as the Global inference ID, offers
    // `us.` geo only otherwise, and lists Global availability in us-west-2.
    // The card gives 1M context, 128K output and Marketplace product
    // prod-mkkamtvun4hci. It is the COMPLEX target in the complexity-pilot
    // router, so that target moves with it.
    id: "anthropic.claude-opus-5-6",
    invokeId: "global.anthropic.claude-opus-5-6",
    crossRegion: true,
    note: "replaced claude-opus-5-5 on 2026-12-22; Marketplace product prod-mkkamtvun4hci",
  },
  {
    // Kept after the 2026-12-22 swap to 5.6: Opus 5.5 requires no data retention
    // agreement, while 5.6 requires the account's data retention mode to be
    // aws_review or higher. That is why it is served alongside 5.6 rather than
    // replaced by it, and it is what the agent evals run on.
    id: "anthropic.claude-opus-5-5",
    invokeId: "global.anthropic.claude-opus-5-5",
    crossRegion: true,
    note: "kept alongside 5.6 on 2026-12-23; Opus 5.5 is available under the account's default data retention mode, 5.6 requires aws_review",
  },
  {
    // Moonshot's successor to Kimi K3, swapped in on 2026-11-10. The model id
    // is `k3.1` with a dot, which is Moonshot's spelling and not a version of
    // ours to normalise. The model card names `global.moonshotai.kimi-k3.1` as
    // the Global inference ID, alongside `us.` and `in.` geo profiles, and
    // quotes $4.00 / $20.00 per 1M tokens on the global one. It lists no
    // Marketplace product id, so `enable-bedrock-models` reports no agreement
    // to create for it, which is the same shape as `kimi-k3` had.
    id: "moonshotai.kimi-k3.1",
    invokeId: "global.moonshotai.kimi-k3.1",
    crossRegion: true,
    note: "replaced kimi-k3 on 2026-11-10; open weight; the model card documents US, India and Global cross-region profiles, and this account selects the global one as it does for every entry",
  },
  {
    // OpenAI's successor in the Sol line, swapped in on 2026-11-17 at the same
    // $2.00 / $10.00 per 1M tokens on the global profile. The model card page
    // was not published when this landed, so the `global.` profile and the
    // pricing come from Bifrost's catalog and the Bedrock pricing page; see
    // `docs/workbench-account.md`, "Adding a Bedrock model later".
    id: "openai.gpt-6.2-sol",
    invokeId: "global.openai.gpt-6.2-sol",
    crossRegion: true,
    note: "replaced gpt-6.1-sol on 2026-11-17; the Marketplace agreement is created by enable-bedrock-models, so the product id is not recorded here until that run reports it",
  },
  {
    id: "openai.gpt-6.1-terra",
    invokeId: "global.openai.gpt-6.1-terra",
    crossRegion: true,
    note: "added alongside gpt-6.1-sol; the Marketplace agreement is created by enable-bedrock-models, so the product id is not recorded here until that run reports it",
  },
  {
    id: "anthropic.claude-haiku-5-5",
    invokeId: "global.anthropic.claude-haiku-5-5",
    crossRegion: true,
    note: "Marketplace product prod-6cyn7tgqazjhu",
  },
  {
    id: "xai.grok-4.7",
    invokeId: "global.xai.grok-4.7",
    crossRegion: true,
    note: "not sold through Marketplace, IAM only; replaced grok-4.6; the us. profile existed and was never used",
  },
  {
    // Amazon's own open-weight coding model, launched 2026-12-01 and swapped
    // in for GLM 5.3 on the same day. Its model card gives 1M context, 128K of
    // output, $1.00 / $3.00 per 1M tokens on the global profile and over 400
    // output tokens per second, and the Bedrock price list charges the same
    // three numbers for the global profile, so the two agree. The card and the
    // news item both document Global cross-region inference, which is the
    // profile the account selects; there is no Marketplace product because it
    // is a first-party Amazon model, so `enable-bedrock-models` reports no
    // offer to create for it, the same shape Grok 4.7 has.
    id: "amazon.ergo-1.0",
    invokeId: "global.amazon.ergo-1.0",
    crossRegion: true,
    note: "replaced glm-5.3 on 2026-12-01; open weight; $1.00 / $3.00 per 1M against glm-5.3's $1.68 / $5.28, and the model card guarantees only a 45-day EOL notice, so it is worth watching",
  },
];

/**
 * The resource ARNs that allow invoking exactly these models and nothing else.
 *
 * Two kinds, because cross-region inference needs both. The request names an
 * inference profile in the account, and Bedrock then invokes the underlying
 * foundation model in whichever region it routes to, so a grant covering only
 * the profile fails the moment routing leaves home. That is more true of a
 * `global.` profile, not less: its destination set is every commercial region
 * AWS chooses, and AWS may add to it.
 *
 * The region is wildcarded on purpose, and this is the part worth reading
 * twice. Enumerating regions was the original objection to narrowing this
 * policy at all, and it was right: the destination set differs per model, it
 * is not frozen, and AWS's documentation says a request fails if any single
 * destination region is blocked, so a "global but US-only" middle setting does
 * not exist. A wrong region list fails intermittently and looks identical to
 * missing model access. Region was never the control we wanted; the model is.
 * So the model is enumerated and the region is not.
 */
export const bedrockInvokeResources = (
  accountId = WORKBENCH_ACCOUNT_ID
): string[] => [
  ...WORKBENCH_MODELS.filter((m) => m.crossRegion).map(
    (m) => `arn:aws:bedrock:*:${accountId}:inference-profile/${m.invokeId}`
  ),
  ...WORKBENCH_MODELS.map(
    (m) => `arn:aws:bedrock:*::foundation-model/${m.id}`
  ),
];
