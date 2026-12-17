import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";

import {
  createConfigGateway,
  GATEWAY_HALVES_BUDGET_MS,
  GATEWAY_HALVES_FAILURE_MARGIN_MS,
  gatewayHalvesBudgetMs,
  PRICING_REFRESH_BUDGET_MS,
} from "./vk-janitor-handler";
import { VK_JANITOR_TIMEOUT_SECONDS } from "./vk-janitor-contract";
import { refreshPricing, type ServedModel } from "./pricing-refresh-core";
import { JanitorFailure } from "./vk-janitor-core";

/** The handler's source, so the anchoring can be asserted where no constant reaches. */
const HANDLER_SOURCE = fs.readFileSync(
  path.resolve(__dirname, "vk-janitor-handler.ts"),
  "utf8",
);

/**
 * The freshness half's deadline, over real transport rather than a fake gateway:
 * a local HTTP server, the same harness `model-metadata-gateway.test.ts` uses.
 *
 * What a fake gateway cannot show is the part that matters here — that the
 * deadline reaches `fetch` and abandons a request already in flight. With only
 * the adapter's per-call bound, a stalled call runs to 60s; a tick makes fifteen
 * of them, so the run outlives the function's 120s timeout and the platform
 * kills it, which counts toward the three-in-a-row `Errors` alarm with no
 * `failed` line to read. The deadline turns that into the named
 * `config-unavailable` failure a refused read already gives.
 */

const models: ServedModel[] = [
  {
    provider: "bedrock",
    id: "global.amazon.ergo-1.0",
    source: "global.amazon.ergo-1.0",
  },
];

const serve = async (
  handler: http.RequestListener,
): Promise<{ baseUrl: string; close: () => Promise<void> }> => {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

describe("the freshness half's deadline over real HTTP", () => {
  it("abandons a stalled gateway at the run's deadline, not at the per-call bound", async () => {
    // The per-call bound here is the default 60s; the deadline is 100ms. Only the
    // deadline can end this run inside the test, which is what proves the abort
    // reaches `fetch` rather than waiting out the call.
    const server = await serve(() => {
      // Never responds. Kept open until the client gives up.
    });
    try {
      const started = Date.now();
      await assert.rejects(
        refreshPricing({
          gateway: createConfigGateway({
            baseUrl: server.baseUrl,
            setupToken: "the-setup-token",
          }),
          models,
          deadline: AbortSignal.timeout(100),
        }),
        (error: unknown) => {
          assert.ok(error instanceof JanitorFailure);
          assert.equal(error.code, "config-unavailable");
          assert.match(error.message, /time budget/);
          return true;
        },
      );
      assert.ok(
        Date.now() - started < 5_000,
        "the deadline ended the request, not the test",
      );
    } finally {
      await server.close();
    }
  });

  it("leaves a gateway that answers inside the deadline unaffected", async () => {
    // The deadline is a ceiling, not a behaviour change: the sync succeeds and
    // the read after it decides, which here is the healthy case.
    const server = await serve((req, res) => {
      const body = req.url?.startsWith("/api/models/details")
        ? {
            models: [
              {
                name: "global.amazon.ergo-1.0",
                provider: "bedrock",
                context_length: 1_048_576,
                input_cost_per_token: 0.00000045,
                output_cost_per_token: 0.0000018,
              },
            ],
          }
        : { status: "success" };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
    try {
      const result = await refreshPricing({
        gateway: createConfigGateway({
          baseUrl: server.baseUrl,
          setupToken: "the-setup-token",
        }),
        models,
        deadline: AbortSignal.timeout(5_000),
      });

      assert.deepEqual(result, {
        bareAfter: 0,
        synced: 1,
        ids: [],
        sources: [],
      });
    } finally {
      await server.close();
    }
  });

  it("keeps the two halves a tick runs inside the function's timeout", () => {
    // These are the arithmetic invariants, and they are necessary rather than
    // sufficient: a 95s clock that starts after revocation has already spent 95s
    // was exactly the bug this pair could not see. What pins the anchoring is
    // the handler's behavioural tests (`vk-janitor-handler.test.ts`, "spends the
    // model halves' clock from handler entry") plus the source assertions at the
    // bottom of this block, which refuse a second `AbortSignal.timeout` inside
    // the handler's body.
    assert.ok(
      GATEWAY_HALVES_BUDGET_MS < VK_JANITOR_TIMEOUT_SECONDS * 1000,
      "the shared clock must sit inside the function timeout",
    );
    assert.ok(
      VK_JANITOR_TIMEOUT_SECONDS * 1000 - GATEWAY_HALVES_BUDGET_MS >=
        GATEWAY_HALVES_FAILURE_MARGIN_MS,
      "the failure margin inside the timeout must be at least what a failure line and reply need",
    );
    assert.ok(
      PRICING_REFRESH_BUDGET_MS <= GATEWAY_HALVES_BUDGET_MS,
      "the pricing cap may only shorten the shared clock, never lengthen it",
    );
    // With Lambda's own countdown the clock is capped at `remaining - margin`,
    // so an invocation that started late, or already spent part of its lease,
    // shortens the clock rather than pushing the abort past the platform kill.
    assert.equal(gatewayHalvesBudgetMs({}), GATEWAY_HALVES_BUDGET_MS);
    assert.equal(
      gatewayHalvesBudgetMs({ remainingMs: 120_000 }),
      GATEWAY_HALVES_BUDGET_MS,
      "a full 120s lease uses the whole budget, which is what the constant is for",
    );
    assert.equal(
      gatewayHalvesBudgetMs({ remainingMs: 60_000 }),
      60_000 - GATEWAY_HALVES_FAILURE_MARGIN_MS,
      "a part-spent lease shortens the clock to leave the failure margin",
    );
    assert.ok(
      gatewayHalvesBudgetMs({ remainingMs: 10_000 }) <= 0,
      "a lease with less than the reserve left has no budget to hand a half",
    );
  });

  it("arms the clock once, at handler entry, and reuses it", () => {
    // The anchoring is a property of the handler's body, and no constant can
    // express it: the pre-fix code created the signal inside the block after
    // the config half and again in the aborted-group branch. One creation in
    // the function, and no other, is what makes every earlier phase spend from
    // the same clock.
    const body = HANDLER_SOURCE.slice(
      HANDLER_SOURCE.indexOf("export const createJanitorHandler"),
      HANDLER_SOURCE.indexOf("/**\n * The config half: the parameter's text"),
    );
    assert.equal(
      body.match(/AbortSignal\.timeout\(/g)?.length,
      1,
      "one timed signal for the whole invocation, created before the first await",
    );
    assert.match(
      body,
      /const halvesBudgetMs = gatewayHalvesBudgetMs\(\{/,
      "the signal comes from the budget helper, which the context can shorten",
    );
    assert.ok(
      body.indexOf("AbortSignal.timeout(") < body.indexOf("deps.createDirectory"),
      "armed before anything is awaited, so an earlier phase cannot escape it",
    );
    // Both halves receive it; neither may create its own. A second
    // `AbortSignal.timeout` naming the halves' budget would be the old shape.
    assert.equal(
      body.match(/runModelMetadata\([^)]*gatewayHalvesDeadline/g)?.length,
      2,
      "both branches hand the metadata half the one clock",
    );
    assert.equal(
      body.match(/runPricingRefresh\([\s\S]{0,200}?gatewayHalvesDeadline/g)?.length,
      2,
      "both branches hand the pricing half the same clock",
    );
  });
});
