import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  BIFROST_CONFIG_PARAMETER_ADVANCED_TIER_BYTES,
  BIFROST_CONFIG_PARAMETER_STANDARD_TIER_BYTES,
  BIFROST_CONFIG_PARAMETER_NAME,
} from "./ecs";
import {
  GOVERNANCE_OVERRIDES_PARAMETER_NAME,
  GOVERNANCE_PARAMETER_STANDARD_TIER_BYTES,
  GOVERNANCE_OVERRIDES_PATH,
  INFERENCE_IDENTITIES_PARAMETER_NAME,
  INFERENCE_IDENTITIES_PATH,
  RECONCILER_PARAMETER_NAMES,
  identitiesParameterValue,
  readInferenceIdentities,
  VK_MINT_TEMPLATE_PARAMETER_NAME,
  createBifrostGovernanceParameters,
  parameterValue,
  readGovernanceOverrides,
  readVkMintTemplate,
} from "./governance-parameters";
import { parseInferenceIdentities } from "./bifrost/inference-identities";
import {
  composeGovernanceDesiredState,
  desiredStateFor,
  parseBifrostDuration,
  validateGovernanceOverrides,
  checkGovernanceOverrides,
  formatGovernanceProblems,
  UNMANAGED_PROVIDERS,
  isUnmanagedProvider,
  type GovernanceBudget,
  type GovernanceOverrides,
  type GovernanceProviderConfig,
} from "./bifrost/governance-desired-state";

/**
 * Step 2 of `docs/bifrost-reconciler.md`: the governance desired state, its
 * parameter, and the validation that fails an apply rather than a tick.
 *
 * The plan names what this test has to prove, and each is a `describe` below:
 *
 * - a changed budget converges on a fake key, and an unchanged one produces no
 *   write — the merge half, `composeGovernanceDesiredState`;
 * - the shape half of the validation refuses every case decision 10 lists: an
 *   unknown field, a malformed budget, a duplicate `reset_duration`, an
 *   `inherit` anywhere it cannot be honoured, and (the one the plan adds here)
 *   an email that is not lowercase or is not a member;
 * - the documents are reviewable and fit: the two committed files parse, their
 *   published values stay under the standard tier, and the parameter names are
 *   the two the plan names.
 *
 * The membership half needs a directory, so `npm test` drives its logic with a
 * literal member set and the real read lives in
 * `scripts/preflight-governance.ts`; that script's own test covers the wiring,
 * the failure text and the fail-closed direction.
 *
 * One rule this file deliberately does not invent: no assertion on the
 * *content* of the overrides document beyond validity. It is empty of people
 * today on purpose — the fleet's numbers are in the template (the Bedrock cap,
 * decision 18 of `docs/bifrost-reconciler.md`) and an entry here is the
 * exception — and a test that pinned `jeff@goodparty.org` would make adding the
 * first real override a two-file change for no reason.
 */

const TEMPLATE = JSON.parse(readVkMintTemplate()) as {
  provider_configs: GovernanceProviderConfig[];
  [key: string]: unknown;
};

/** The template's provider list, which is the inherited field in most cases. */
const TEMPLATE_PROVIDERS = TEMPLATE.provider_configs;

const override = (value: unknown): GovernanceOverrides =>
  value as GovernanceOverrides;

/** The validation problems for one override, keyed to that person. */
const problemsFor = (value: unknown, isMember?: (email: string) => boolean) =>
  validateGovernanceOverrides(
    { "someone@goodparty.org": value },
    isMember ? { isMember } : {},
  );

const messages = (value: unknown, isMember?: (email: string) => boolean) =>
  problemsFor(value, isMember).map((problem) => problem.message);

describe("the merge, field by field (decision 9)", () => {
  it("keeps every template field an override does not name", () => {
    const composed = composeGovernanceDesiredState(TEMPLATE, {
      budgets: [{ max_limit: 250, reset_duration: "1M" }],
    });

    assert.deepEqual(
      composed.provider_configs,
      TEMPLATE_PROVIDERS,
      "a budget-only override must not drop the model policy",
    );
    assert.equal(composed.description, TEMPLATE.description);
    assert.equal(composed.is_active, TEMPLATE.is_active);
    assert.deepEqual(composed.budgets, [
      { max_limit: 250, reset_duration: "1M" },
    ]);
  });

  it("replaces the whole provider list when an override names it, and merges nothing", () => {
    // A replacement set on the wire: an override that narrows one provider is
    // the whole list it means, not the template's list with one entry edited.
    // Anything else would make "narrow bedchrock's models" silently keep every
    // other template entry the author never mentioned.
    const narrowed: GovernanceProviderConfig[] = [
      {
        provider: "bedrock",
        allowed_models: ["us.anthropic.claude-sonnet-5-5"],
        key_ids: ["*"],
      },
    ];
    const composed = composeGovernanceDesiredState(TEMPLATE, {
      provider_configs: narrowed,
    });
    assert.deepEqual(composed.provider_configs, narrowed);
    assert.notDeepEqual(composed.provider_configs, TEMPLATE_PROVIDERS);
  });

  it('treats "inherit" as the template value, and as the same thing as absent', () => {
    const inherited = composeGovernanceDesiredState(TEMPLATE, {
      provider_configs: "inherit",
    });
    const absent = composeGovernanceDesiredState(TEMPLATE, {});
    assert.deepEqual(inherited, absent);
    assert.deepEqual(inherited.provider_configs, TEMPLATE_PROVIDERS);
  });

  it("carries a provider entry's budget through the merge, inherited and overridden", () => {
    // Decision 18: a per-provider cap is part of a provider entry, so it is
    // inherited with the entry and replaced with it — there is no separate
    // "budget" field at the top level to merge. Both directions, because the
    // consequence of the second is real and worth pinning: an override that
    // restates the provider list without a budget drops the template's cap.
    const withOverride = composeGovernanceDesiredState(TEMPLATE, {
      budgets: [{ max_limit: 250, reset_duration: "1M" }],
    });
    assert.deepEqual(
      withOverride.provider_configs,
      TEMPLATE_PROVIDERS,
      "a key-level budget must not disturb the entry that carries the cap",
    );

    const restated = composeGovernanceDesiredState(TEMPLATE, {
      provider_configs: [
        {
          provider: "bedrock",
          allowed_models: ["global.anthropic.claude-sonnet-5-5"],
          key_ids: ["*"],
          budgets: [{ max_limit: 2000, reset_duration: "1M" }],
        },
      ],
    });
    assert.deepEqual(restated.provider_configs, [
      {
        provider: "bedrock",
        allowed_models: ["global.anthropic.claude-sonnet-5-5"],
        key_ids: ["*"],
        budgets: [{ max_limit: 2000, reset_duration: "1M" }],
      },
    ]);
  });

  it("never carries a metadata key or a sentinel onto the wire", () => {
    const composed = composeGovernanceDesiredState(TEMPLATE, {
      $comment: "a note that is not a field",
      provider_configs: "inherit",
    } as never);
    assert.ok(!("$comment" in composed));
    assert.ok(!Object.values(composed).includes("inherit" as never));
    for (const value of Object.values(composed)) {
      assert.notEqual(value, "inherit");
    }
  });

  it("composes the template alone for somebody with no override", () => {
    assert.deepEqual(
      composeGovernanceDesiredState(TEMPLATE),
      composeGovernanceDesiredState(TEMPLATE, undefined),
    );
  });

  it("looks an override up by lowercase email, whichever case the caller holds", () => {
    const overrides = override({
      "someone@goodparty.org": {
        budgets: [{ max_limit: 100, reset_duration: "1M" }],
      },
    });
    const fromLower = desiredStateFor(TEMPLATE, overrides, "someone@goodparty.org");
    const fromMixed = desiredStateFor(TEMPLATE, overrides, "SomeOne@GoodParty.org");
    assert.deepEqual(fromMixed, fromLower);
    assert.deepEqual(fromLower.budgets, [{ max_limit: 100, reset_duration: "1M" }]);
  });

  it("converges a changed budget and leaves an unchanged one alone", () => {
    // The plan's step 2 wording, as far as a pure function can carry it: the
    // same desired state compares equal, a retuned limit does not. Step 3's
    // diff is what turns this into "no PUT"; what this pins is that the desired
    // state is stable enough for a diff to be meaningful.
    const overrides = override({
      "someone@goodparty.org": {
        budgets: [{ max_limit: 250, reset_duration: "1M" }],
      },
    });
    const first = desiredStateFor(TEMPLATE, overrides, "someone@goodparty.org");
    const again = desiredStateFor(TEMPLATE, overrides, "someone@goodparty.org");
    assert.deepEqual(first, again);

    const retuned = desiredStateFor(
      TEMPLATE,
      override({
        "someone@goodparty.org": {
          budgets: [{ max_limit: 300, reset_duration: "1M" }],
        },
      }),
      "someone@goodparty.org",
    );
    const [before] = first.budgets as GovernanceBudget[];
    const [after] = retuned.budgets as GovernanceBudget[];
    assert.equal(before.max_limit, 250);
    assert.equal(after.max_limit, 300);
    assert.equal(after.reset_duration, before.reset_duration, "the budget's identity is its reset duration");
  });
});

describe("durations are Bifrost's, not an approximation of them", () => {
  /** The table is the gateway's own `ParseDuration`, at `transports/v2.4.0`. */
  const ACCEPTED: Array<[string, number]> = [
    // Bifrost's suffixed forms, multiplied out of a bare number.
    ["1d", 24 * 60 * 60 * 1000],
    ["2d", 2 * 24 * 60 * 60 * 1000],
    ["1w", 7 * 24 * 60 * 60 * 1000],
    ["1M", 30 * 24 * 60 * 60 * 1000],
    // The suffixed branch parses its prefix with `time.ParseDuration` too, so a
    // fractional month is accepted — 1.5 * 30 days. Not a shape this deployment
    // uses, and worth pinning because it is the sort of thing a hand-written
    // validator refuses and the gateway does not.
    ["1.5M", 45 * 24 * 60 * 60 * 1000],
    ["1Q", 90 * 24 * 60 * 60 * 1000],
    ["1Y", 365 * 24 * 60 * 60 * 1000],
    // Go's forms, which are what a suffix-less duration falls through to.
    ["30s", 30 * 1000],
    ["5m", 5 * 60 * 1000],
    ["1h", 60 * 60 * 1000],
    ["1h30m", 90 * 60 * 1000],
    ["500ms", 500],
  ];

  for (const [duration, milliseconds] of ACCEPTED) {
    it(`accepts "${duration}"`, () => {
      assert.equal(parseBifrostDuration(duration), milliseconds);
    });
  }

  const REFUSED = [
    "", // empty is Bifrost's own first check
    "1q", // a lowercase q is not a quarter; the pinned tests say so explicitly
    "q",
    "M", // a bare suffix with no multiplier
    "1x",
    "1M1d", // one suffix, not a Go-style compound
    "five minutes",
    "5", // no unit at all
  ];

  for (const duration of REFUSED) {
    it(`refuses "${duration}"`, () => {
      assert.equal(parseBifrostDuration(duration), undefined);
    });
  }

  it("refuses a non-positive duration as a budget window, not only as unparseable", () => {
    // `ParseDuration` accepts "0"; the budget's `BeforeSave` refuses `d <= 0`.
    // Both refusals are the same answer here.
    assert.equal(parseBifrostDuration("0"), 0);
    assert.ok(
      messages({ budgets: [{ max_limit: 10, reset_duration: "0" }] }).some((m) =>
        m.includes("positive duration"),
      ),
    );
    assert.ok(
      messages({ budgets: [{ max_limit: 10, reset_duration: "-1h" }] }).some((m) =>
        m.includes("positive duration"),
      ),
    );
  });
});

describe("the validation refuses what the gateway would refuse later (decision 10)", () => {
  it("accepts the three shapes the document's comment shows", () => {
    assert.deepEqual(
      problemsFor({ budgets: [{ max_limit: 250, reset_duration: "1M" }] }),
      [],
    );
    assert.deepEqual(
      problemsFor({
        rate_limit: { request_max_limit: 600, request_reset_duration: "5m" },
      }),
      [],
    );
    assert.deepEqual(
      problemsFor({
        provider_configs: [
          {
            provider: "bedrock",
            allowed_models: ["us.anthropic.claude-sonnet-5-5"],
            key_ids: ["*"],
          },
        ],
        calendar_aligned: true,
      }),
      [],
    );
    assert.deepEqual(problemsFor({ provider_configs: "inherit" }), []);
    assert.deepEqual(problemsFor({}), []);
  });

  it("refuses an override that names a key the merge does not understand", () => {
    // A misspelled field is the one that does not announce itself: a merge that
    // only copies fields it knows would silently drop it, and the person would
    // find out when their limit never applied.
    const found = problemsFor({ budget: [{ max_limit: 250, reset_duration: "1M" }] });
    assert.equal(found.length, 1);
    assert.equal(found[0].path, "someone@goodparty.org.budget");
    assert.match(found[0].message, /is not a field of the desired state/);
  });

  it("refuses a malformed budget, in each of the three ways it can be malformed", () => {
    const nonNumeric = problemsFor({
      budgets: [{ max_limit: "250", reset_duration: "1M" }],
    });
    assert.ok(nonNumeric.some((p) => p.path.endsWith("max_limit")));

    const negative = problemsFor({
      budgets: [{ max_limit: -5, reset_duration: "1M" }],
    });
    assert.ok(negative.some((p) => p.path.endsWith("max_limit")));

    const badDuration = problemsFor({
      budgets: [{ max_limit: 250, reset_duration: "1 month" }],
    });
    assert.ok(badDuration.some((p) => p.path.endsWith("reset_duration")));

    const notAnArray = problemsFor({ budgets: { max_limit: 250 } });
    assert.ok(notAnArray.some((p) => p.message.includes("array of budgets")));
  });

  it("refuses a duplicate reset_duration, because the reconciler matches by it", () => {
    const found = problemsFor({
      budgets: [
        { max_limit: 100, reset_duration: "1M" },
        { max_limit: 50, reset_duration: "1M" },
      ],
    });
    assert.equal(found.length, 1);
    assert.equal(found[0].path, "someone@goodparty.org.budgets[1].reset_duration");
    assert.match(found[0].message, /duplicates/);
  });

  it('refuses "inherit" anywhere it cannot be honoured', () => {
    // Top level, on a field that already inherits by being absent.
    const topLevel = problemsFor({ budgets: "inherit" });
    assert.ok(topLevel.some((p) => p.path.endsWith(".budgets")));

    // Inside a provider config, a budget and a rate limit: there is nothing
    // inside any of them to inherit from.
    const provider = problemsFor({
      provider_configs: [{ provider: "bedrock", allowed_models: "inherit" }],
    });
    assert.ok(provider.some((p) => /inherit/.test(p.message)));

    const budget = problemsFor({
      budgets: [{ max_limit: "inherit", reset_duration: "1M" }],
    });
    assert.ok(budget.some((p) => /inherit/.test(p.message)));

    const rateLimit = problemsFor({
      rate_limit: { request_max_limit: "inherit" },
    });
    assert.ok(rateLimit.some((p) => /inherit/.test(p.message)));
  });

  it("refuses a budget id, which would be written and never read", () => {
    const found = problemsFor({
      budgets: [{ id: "budget-1", max_limit: 250, reset_duration: "1M" }],
    });
    assert.equal(found.length, 1);
    assert.match(found[0].message, /matched by reset_duration/);
  });

  it("refuses a rate limit that cannot mean anything", () => {
    // On the wire an empty rate_limit removes the key's limit, so an override
    // that names nothing must not be read as "remove it".
    assert.ok(
      messages({ rate_limit: {} }).some((m) => m.includes("removes the key's limit")),
    );
    // A maximum with no window, and a window with no maximum, are both refused
    // by `TableRateLimit.BeforeSave`; the same rule here is one step earlier.
    assert.ok(
      messages({ rate_limit: { request_max_limit: 600 } }).some((m) =>
        m.includes("required when request_max_limit"),
      ),
    );
    assert.ok(
      messages({ rate_limit: { request_reset_duration: "5m" } }).some((m) =>
        m.includes("no request_max_limit"),
      ),
    );
    assert.ok(
      messages({ rate_limit: { request_max_limit: 0, request_reset_duration: "5m" } }).some(
        (m) => m.includes("greater than zero"),
      ),
    );
  });

  it("refuses a provider list that names one provider twice", () => {
    const found = problemsFor({
      provider_configs: [
        { provider: "bedrock", key_ids: ["*"] },
        { provider: "bedrock", key_ids: ["*"] },
      ],
    });
    assert.equal(found.length, 1);
    assert.equal(
      found[0].path,
      "someone@goodparty.org.provider_configs[1].provider",
    );
  });

  it("refuses a provider config with no provider, an empty model list, or a nested limit", () => {
    assert.ok(
      messages({ provider_configs: [{ key_ids: ["*"] }] }).some((m) =>
        m.includes("must name the provider"),
      ),
    );
    assert.ok(
      messages({
        provider_configs: [{ provider: "bedrock", allowed_models: [] }],
      }).some((m) => m.includes("non-empty array")),
    );
    // A provider entry's own `budgets` is supported (decision 18); the two
    // nested limits beside it are not, and a config that names one is a
    // mechanism nobody wrote rather than a value silently ignored.
    for (const field of ["model_budgets", "rate_limit"] as const) {
      assert.ok(
        messages({
          provider_configs: [{ provider: "bedrock", [field]: [] }],
        }).some((m) => m.includes("is not a field of a provider config")),
        `${field} must be refused inside a provider config`,
      );
    }
  });

  it("accepts a provider entry's own budget, and refuses a bad one at its own path", () => {
    // Decision 18: the same budget shape as the key's, validated by the same
    // `checkBudgets` rather than a second set of rules, so the path is the one
    // the author has to go and edit.
    assert.deepEqual(
      problemsFor({
        provider_configs: [
          {
            provider: "bedrock",
            key_ids: ["*"],
            budgets: [{ max_limit: 1500, reset_duration: "1M" }],
          },
        ],
      }),
      [],
    );
    // An empty array is the "this entry has none" spelling the body uses, so it
    // is accepted rather than reported as a budget that means nothing.
    assert.deepEqual(
      problemsFor({
        provider_configs: [{ provider: "fireworks", key_ids: ["*"], budgets: [] }],
      }),
      [],
    );

    const malformed = problemsFor({
      provider_configs: [
        { provider: "bedrock", budgets: [{ max_limit: "1500", reset_duration: "1M" }] },
      ],
    });
    assert.equal(malformed.length, 1);
    assert.equal(
      malformed[0].path,
      "someone@goodparty.org.provider_configs[0].budgets[0].max_limit",
    );

    const badDuration = problemsFor({
      provider_configs: [
        { provider: "bedrock", budgets: [{ max_limit: 1500, reset_duration: "1 month" }] },
      ],
    });
    assert.ok(
      badDuration.some(
        (p) =>
          p.path ===
          "someone@goodparty.org.provider_configs[0].budgets[0].reset_duration",
      ),
    );

    // Not an array at all, and a duplicate `reset_duration`: the second is the
    // rule the gateway and the key-level set both refuse, reused here rather
    // than restated.
    assert.ok(
      messages({
        provider_configs: [{ provider: "bedrock", budgets: { max_limit: 1500 } }],
      }).some((m) => m.includes("array of budgets")),
    );
    const duplicated = problemsFor({
      provider_configs: [
        {
          provider: "bedrock",
          budgets: [
            { max_limit: 1500, reset_duration: "1M" },
            { max_limit: 500, reset_duration: "1M" },
          ],
        },
      ],
    });
    assert.equal(duplicated.length, 1);
    assert.equal(
      duplicated[0].path,
      "someone@goodparty.org.provider_configs[0].budgets[1].reset_duration",
    );
    assert.match(duplicated[0].message, /duplicates/);
  });

  it('refuses "inherit" inside a provider config\'s budgets, as anywhere else in one', () => {
    const found = problemsFor({
      provider_configs: [{ provider: "bedrock", budgets: "inherit" }],
    });
    assert.equal(found.length, 1);
    assert.equal(
      found[0].path,
      "someone@goodparty.org.provider_configs[0].budgets",
    );
    assert.match(found[0].message, /inherit/);
  });

  it("refuses an override that names an unmanaged provider, and still accepts a legitimate one", () => {
    // Until 2026-12-15 `azure` was in `UNMANAGED_PROVIDERS`. The engineer made
    // it a managed provider (its entry is in the template with a $100/month
    // budget), so the list is empty today. The refusal path is kept and
    // exercised here by adding a stand-in name for the duration of the test:
    // the mechanism is what would stop a future unmanaged provider slipping in.
    assert.ok(
      !(UNMANAGED_PROVIDERS as readonly string[]).includes("azure"),
      "azure is a managed provider as of 2026-12-15, with its own entry and budget in the template",
    );

    const unmanagedList = UNMANAGED_PROVIDERS as string[];
    unmanagedList.push("unmanaged-test-provider");
    try {
      const refused = problemsFor({
        provider_configs: [
          {
            provider: "unmanaged-test-provider",
            allowed_models: ["m"],
            key_ids: ["*"],
          },
        ],
      });
      assert.equal(refused.length, 1, JSON.stringify(refused));
      assert.equal(refused[0].path, "someone@goodparty.org.provider_configs[0].provider");
      assert.match(refused[0].message, /unmanaged by decision/);
      assert.match(refused[0].message, /foundry-backup-provider\.md/);

      // The composition now refuses it too, and that is the other half rather
      // than a duplicate. The validator runs where a document is *published*; the
      // janitor and the mint read the published parameters and cast them on the
      // stated assumption that what they read was validated at apply time. A
      // write straight to `/bifrost/governance-overrides` — an
      // `aws ssm put-parameter --overwrite` from a workflow file, which is a
      // route no CODEOWNERS pattern covers — would reach a managed key with no
      // validator in its path. `composeGovernanceDesiredState` is the one
      // function both writers go through, so the refusal is repeated there and
      // this is the test that pins it.
      assert.throws(
        () =>
          composeGovernanceDesiredState(TEMPLATE, {
            provider_configs: [{ provider: "unmanaged-test-provider", key_ids: ["*"] }],
          }),
        (error: unknown) =>
          error instanceof Error &&
          /unmanaged by decision/.test(error.message) &&
          /unmanaged-test-provider/.test(error.message),
        "the composition must refuse an unmanaged provider even when validation was skipped",
      );
      // And the same refusal from the template side, because the template is the
      // other source and the janitor composes it into every managed key.
      assert.throws(
        () =>
          composeGovernanceDesiredState(
            {
              ...TEMPLATE,
              provider_configs: [
                ...(TEMPLATE.provider_configs ?? []),
                { provider: "unmanaged-test-provider", key_ids: ["*"] },
              ],
            },
            {},
          ),
        /unmanaged by decision/,
        "a template that names an unmanaged provider must fail at composition, not reach every key",
      );
      // Surrounding whitespace must not be a way past either door. The gateway
      // trims a provider name before it stores or compares it
      // (`strings.TrimSpace(pc.Provider)` in `handlers/governance.go`), so a body
      // naming `" unmanaged-test-provider "` is accepted and held as
      // `unmanaged-test-provider` — an exact-match guard would let through the
      // one spelling the gateway normalises into the thing it refuses. Measured
      // on the pinned image: `" azure "` was accepted and stored as `azure`,
      // while `"Azure"` is answered `400 invalid provider name`, which is why
      // only trimming is pinned here.
      for (const spelling of [
        " unmanaged-test-provider ",
        "\tunmanaged-test-provider\n",
        "  unmanaged-test-provider",
      ]) {
        assert.equal(
          isUnmanagedProvider(spelling),
          true,
          `${JSON.stringify(spelling)} normalises to the unmanaged name at the gateway and must be refused`,
        );
        assert.throws(
          () =>
            composeGovernanceDesiredState(TEMPLATE, {
              provider_configs: [{ provider: spelling, key_ids: ["*"] }],
            }),
          /unmanaged by decision/,
          `${JSON.stringify(spelling)} must not compose into a managed key`,
        );
      }
    } finally {
      unmanagedList.pop();
    }

    // A guard that refuses everything is not a guard: the legitimate shapes the
    // document's comment shows still pass, and all three managed providers still
    // pass by name.
    assert.deepEqual(
      problemsFor({
        provider_configs: [
          {
            provider: "bedrock",
            allowed_models: ["global.anthropic.claude-sonnet-5-5"],
            key_ids: ["*"],
            budgets: [{ max_limit: 2000, reset_duration: "1M" }],
          },
          { provider: "fireworks", key_ids: ["*"] },
          { provider: "azure", allowed_models: ["Microsoft-Decision-1.1", "gpt-6-luna-decisions"], key_ids: ["*"] },
        ],
        calendar_aligned: true,
      }),
      [],
    );
    // And the sentinel is still honoured for the field it exists for, which is
    // not a provider name and must not be refused by this check.
    assert.deepEqual(problemsFor({ provider_configs: "inherit" }), []);
  });

  it("refuses an email that is not an email, and one that is not lowercase", () => {
    const notAnEmail = validateGovernanceOverrides({ "jeff": {} });
    assert.equal(notAnEmail.length, 1);
    assert.match(notAnEmail[0].message, /not an email address/);

    const notLowercase = validateGovernanceOverrides({ "Jeff@goodparty.org": {} });
    assert.equal(notLowercase.length, 1);
    assert.match(notLowercase[0].message, /not lowercase/);
  });

  it("refuses an email that is not in the Engineers group, when a member set is given", () => {
    const members = new Set(["someone@goodparty.org"]);
    assert.deepEqual(
      validateGovernanceOverrides(
        { "someone@goodparty.org": { calendar_aligned: true } },
        { isMember: (email) => members.has(email) },
      ),
      [],
    );

    const found = validateGovernanceOverrides(
      { "departed@goodparty.org": {} },
      { isMember: (email) => members.has(email) },
    );
    assert.equal(found.length, 1);
    assert.equal(found[0].path, "departed@goodparty.org");
    assert.match(found[0].message, /not in the Engineers group/);
  });

  it("allows only one metadata field, and only at the top level", () => {
    assert.deepEqual(
      validateGovernanceOverrides({ $comment: ["a note", "another"] }),
      [],
    );
    const unknownMetadata = validateGovernanceOverrides({ $schema: "x" });
    assert.equal(unknownMetadata.length, 1);
    assert.match(unknownMetadata[0].message, /not a metadata field/);

    // Inside an override it is not a field of the merge, so it would reach the
    // gateway or be dropped silently; both are refused.
    const nested = validateGovernanceOverrides({
      "someone@goodparty.org": { $comment: "note" },
    });
    assert.equal(nested.length, 1);
    assert.match(nested[0].message, /belongs at the top level/);
  });

  it("refuses a document that is not an object keyed by email", () => {
    assert.equal(validateGovernanceOverrides([]).length, 1);
    assert.equal(validateGovernanceOverrides("nope").length, 1);
    assert.equal(validateGovernanceOverrides(null).length, 1);
    assert.equal(checkGovernanceOverrides("{ not json").length, 1);
  });

  it("reports every problem at once, at a path a reviewer can find", () => {
    const found = validateGovernanceOverrides({
      "Bad@goodparty.org": { budget: [] },
      "someone@goodparty.org": { budgets: [{ max_limit: -1, reset_duration: "1q" }] },
    });
    const paths = found.map((p) => p.path);
    assert.ok(paths.includes("Bad@goodparty.org"));
    assert.ok(paths.includes("Bad@goodparty.org.budget"));
    assert.ok(paths.includes("someone@goodparty.org.budgets[0].max_limit"));
    assert.ok(paths.includes("someone@goodparty.org.budgets[0].reset_duration"));

    // The formatter is what a failed apply prints, so it names every path.
    const text = formatGovernanceProblems(found);
    for (const problemPath of paths) {
      assert.ok(text.includes(problemPath), `${problemPath} is missing from the message`);
    }
  });
});

describe("the committed documents and their parameters", () => {
  it("uses the two parameter names the plan names, beside /bifrost/config", () => {
    assert.equal(VK_MINT_TEMPLATE_PARAMETER_NAME, "/bifrost/vk-mint-template");
    assert.equal(GOVERNANCE_OVERRIDES_PARAMETER_NAME, "/bifrost/governance-overrides");
    assert.equal(BIFROST_CONFIG_PARAMETER_NAME, "/bifrost/config");
    assert.deepEqual([...RECONCILER_PARAMETER_NAMES], [
      VK_MINT_TEMPLATE_PARAMETER_NAME,
      GOVERNANCE_OVERRIDES_PARAMETER_NAME,
      INFERENCE_IDENTITIES_PARAMETER_NAME,
    ]);
    assert.equal(INFERENCE_IDENTITIES_PARAMETER_NAME, "/bifrost/inference-identities");
    // The override name must not be the template's, and neither may collide with
    // the config store's own parameter.
    assert.notEqual(VK_MINT_TEMPLATE_PARAMETER_NAME, GOVERNANCE_OVERRIDES_PARAMETER_NAME);
    for (const name of RECONCILER_PARAMETER_NAMES) {
      assert.notEqual(name, BIFROST_CONFIG_PARAMETER_NAME);
    }
  });

  it("publishes both documents as valid JSON with no secret in them, and no metadata", () => {
    for (const text of [
      readVkMintTemplate(),
      readGovernanceOverrides(),
      readInferenceIdentities(),
    ]) {
      // The template and overrides are strict JSON; the identities document is
      // JSONC, so it is validated by its own parser and published through the
      // comment-stripping value function below.
      if (text === readInferenceIdentities()) {
        assert.doesNotThrow(() => identitiesParameterValue(text));
        assert.doesNotThrow(() => parseInferenceIdentities(text));
      } else {
        assert.doesNotThrow(() => JSON.parse(text));
        assert.doesNotThrow(() => parameterValue(text));
      }
      // A credential in a `String` parameter is readable by anything that can
      // call `GetParameter`; the template's values are refs (`env.NAME`) and the
      // overrides document is budgets and model lists.
      assert.doesNotMatch(text, /sk-[A-Za-z0-9]{8,}/);
      assert.doesNotMatch(text, /AKIA[0-9A-Z]{16}/);
    }

    // `$comment` is the document's own documentation, not desired state: it is
    // stripped before publication, so the published value carries no metadata
    // key at all and the byte check measures what is actually written.
    // The identities parameter is plain JSON once published: comments stripped.
    const identitiesPublished = identitiesParameterValue(
      readInferenceIdentities(),
    );
    assert.doesNotThrow(() => JSON.parse(identitiesPublished));
    assert.ok(
      !/^\s*\/\//m.test(identitiesPublished),
      "a comment line reached the identities parameter",
    );

    const published = JSON.parse(
      parameterValue(readGovernanceOverrides()),
    ) as Record<string, unknown>;
    for (const field of ["$comment", "$schema"]) {
      assert.ok(!(field in published), `${field} reached the published parameter`);
    }
    assert.ok(
      !parameterValue(readGovernanceOverrides()).includes("$comment"),
      "the published overrides value still carries the $comment block",
    );
  });

  it("keeps the template's own provider budgets valid by the same rules an override obeys", () => {
    // The template is not validated by `checkGovernanceOverrides` (it is not
    // keyed by email and carries fields an override may not), so its per-provider
    // budgets would otherwise be data no rule had read. The field is a human's
    // edit to a committed file either way, and a duration the gateway refuses
    // there is the same `400` on every tick as one in an override.
    const template = JSON.parse(readVkMintTemplate()) as {
      provider_configs?: GovernanceProviderConfig[];
    };
    const entries = template.provider_configs ?? [];

    // Everything the template gives a budget to has to survive the very check an
    // override's entry would: the same shape, so restating it as an override
    // verbatim is accepted.
    const asOverrideEntries = entries
      .filter((entry) => (entry.budgets ?? []).length > 0)
      .map((entry) => ({ ...entry }));
    assert.ok(
      asOverrideEntries.length > 0,
      "the template carries no provider budget, so decision 18 is not in effect",
    );
    assert.deepEqual(
      problemsFor({ provider_configs: asOverrideEntries }),
      [],
      "a provider budget the template commits must be one an override could also commit",
    );
  });

  it("keeps each document under the standard tier's 4 KiB, measured as published", () => {
    assert.equal(GOVERNANCE_PARAMETER_STANDARD_TIER_BYTES, 4096);
    // This used to assert that the governance documents and `config.json` share
    // one ceiling, `ecs.ts`'s `BIFROST_CONFIG_PARAMETER_STANDARD_TIER_BYTES`.
    // They no longer do: step 1 of `docs/foundry-backup-provider.md` put
    // `/bifrost/config` on the Advanced tier. What is left is the standard-tier
    // number these two documents are actually held to, pinned as that and not
    // as "whatever the gateway file's ceiling happens to be".
    assert.equal(BIFROST_CONFIG_PARAMETER_STANDARD_TIER_BYTES, 4096);
    // And the two limits are demonstrably different now, so nobody reads the
    // standard constant above as the gateway file's ceiling.
    assert.ok(
      GOVERNANCE_PARAMETER_STANDARD_TIER_BYTES <
        BIFROST_CONFIG_PARAMETER_ADVANCED_TIER_BYTES,
      "the governance documents must not have followed /bifrost/config onto the Advanced tier",
    );

    for (const [name, text] of [
      [VK_MINT_TEMPLATE_PARAMETER_NAME, readVkMintTemplate()],
      [GOVERNANCE_OVERRIDES_PARAMETER_NAME, readGovernanceOverrides()],
    ] as const) {
      const bytes = Buffer.byteLength(parameterValue(text), "utf8");
      assert.ok(
        bytes < GOVERNANCE_PARAMETER_STANDARD_TIER_BYTES,
        `${name} is ${bytes} bytes and the standard tier holds ${GOVERNANCE_PARAMETER_STANDARD_TIER_BYTES}; past that the parameter needs tier: "Advanced"`,
      );
    }

    // And the room the plan budgets for: the committed document is a few bytes
    // of `{}` published, so an empty document is not eating the room a
    // per-person override needs. 3 KiB is the plan's working figure.
    const empty = Buffer.byteLength(parameterValue(readGovernanceOverrides()), "utf8");
    assert.ok(
      empty < 512,
      `the empty overrides document is ${empty} bytes published; the $comment block is not being stripped`,
    );
  });

  it("keeps the template's own shape tests true after the repository move", () => {
    // The template file did not change in this step; what changed is who reads
    // it. `vk-mint-template.test.ts` still owns its content, and this asserts
    // the two tests read the same bytes so a move cannot silently desynchronise
    // them.
    const direct = fs.readFileSync(
      path.resolve(__dirname, "bifrost/vk-mint-template.json"),
      "utf8",
    );
    assert.equal(readVkMintTemplate(), direct);
    assert.equal(
      path.resolve(__dirname, "bifrost/governance-overrides.json"),
      GOVERNANCE_OVERRIDES_PATH,
    );
  });

  it("validates the committed overrides document, shape and all", () => {
    // No member set here: `npm test` holds no credentials by design
    // (`deploy.yml` runs the suite in the credential-free job). The membership
    // half runs in the deploy workflow.
    assert.deepEqual(checkGovernanceOverrides(readGovernanceOverrides()), []);
  });

  it("keeps the overrides document's leading comment, so it explains its own rules", () => {
    // JSON has no comments, and a document that cannot state its merge rules
    // gets them restated in three files and drifts. `$comment` is where they
    // live; it is stripped before the parameter is written, which is what makes
    // the paragraph free.
    const parsed = JSON.parse(readGovernanceOverrides()) as { $comment?: unknown };
    assert.ok(parsed.$comment, "the document keeps its $comment block");
    const lines = Array.isArray(parsed.$comment)
      ? parsed.$comment
      : [parsed.$comment];
    const text = lines.join("\n");
    for (const phrase of [
      "field by field",
      "inherit",
      "lowercase",
      "Durations",
      "calendar_aligned",
      "rate limit",
    ]) {
      assert.ok(
        text.toLowerCase().includes(phrase.toLowerCase()),
        `the document's own explanation no longer mentions "${phrase}"`,
      );
    }
  });
});

describe("the call sites that make the validation run", () => {
  /**
   * Step 5 of `docs/foundry-backup-provider.md` (§7.1). The guard is only as
   * good as its call sites: every existing test called
   * `checkGovernanceOverrides` directly, so the three call sites below could be
   * deleted and the suite would stay green. Each test here drives the call site
   * rather than the function it calls.
   */

  it("throws from createBifrostGovernanceParameters on a bad overrides document", () => {
    // The Pulumi program's call site. `createBifrostGovernanceParameters` runs
    // the validation as the program is evaluated, so a bad document fails a
    // preview instead of publishing a parameter the janitor would `400`
    // against on every tick. Driven with a fake provider and a deliberately bad
    // document: the validation runs before any resource is constructed, so
    // nothing here reaches AWS or a Pulumi runtime.
    //
    // The bad document was an unmanaged provider (`azure`) until 2026-12-15,
    // when azure became a managed provider and `UNMANAGED_PROVIDERS` emptied.
    // Any validation failure proves the call site; this one is a misplaced
    // `inherit` inside a provider config, which is always refused.
    const bad = JSON.stringify({
      "someone@goodparty.org": {
        provider_configs: [{ provider: "bedrock", budgets: "inherit" }],
      },
    });

    assert.throws(
      () =>
        createBifrostGovernanceParameters({
          provider: {} as never,
          tags: {},
          documents: { overrides: bad },
        }),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes("governance-overrides.json") &&
        /inherit/.test(error.message),
      "a bad overrides document must throw before any parameter is created",
    );

    // And the refusal is the *validation's*, not an incidental failure: with a
    // good document the same call gets past the validation and fails later, at
    // the resource, which is how a Pulumi program without a runtime behaves
    // (`provider.getPackage is not a function`, from the fake provider).
    //
    // The predicate has to tell those two apart: the validation's own message
    // is `<path> has N problems`, which also lacks the failure's wording, so a
    // `problems.length >= 0` regression would pass both halves and the
    // `index.ts` assertion beside it. Asserting on the validation's message
    // shape is what actually pins it — the refusal names the file, the later
    // failure does not. The SSM byte-limit error names the *parameter*
    // (`/bifrost/governance-overrides`), not the `.json` file, so it cannot be
    // mistaken for a validation refusal either.
    assert.throws(
      () =>
        createBifrostGovernanceParameters({
          provider: {} as never,
          tags: {},
          documents: { overrides: "{}" },
        }),
      (error: unknown) =>
        error instanceof Error &&
        !/has \d+ problems?:\n/.test(error.message) &&
        !error.message.includes("governance-overrides.json"),
      "an empty overrides document must get past the validation and fail later, at the resource",
    );
  });

  it("is still called from index.ts, which is the call the test above cannot see", () => {
    // Deleting the call from `index.ts` would leave the test above green and
    // publish nothing. A source-level assertion is what this repository already
    // uses for that class of wiring (`bifrost-vk-mint.test.ts`,
    // `bifrost-vk-janitor.test.ts`, `alarms.test.ts` all read `index.ts`).
    const indexSource = fs.readFileSync(path.resolve(__dirname, "index.ts"), "utf8");
    assert.match(
      indexSource,
      /import \{ createBifrostGovernanceParameters \} from "\.\/governance-parameters";/,
      "index.ts no longer imports createBifrostGovernanceParameters",
    );
    const call = /const governance = createBifrostGovernanceParameters\(\{([\s\S]*?)\n\}\);/.exec(
      indexSource,
    );
    assert.ok(call, "index.ts no longer calls createBifrostGovernanceParameters");
    // The provider is the workbench one, and both parameters it returns are
    // used by the mint's grant — a call whose result is discarded would create
    // the parameters and wire nothing to them.
    assert.match(call[1], /provider,/);
    assert.match(call[1], /tags:/);
    for (const use of [
      "governance.template.name",
      "governance.overrides.name",
      "templateParameter: governance.template",
      "overridesParameter: governance.overrides",
    ]) {
      assert.ok(indexSource.includes(use), `index.ts no longer uses ${use}`);
    }
  });
});
