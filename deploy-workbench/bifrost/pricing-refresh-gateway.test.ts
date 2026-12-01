import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import {
  createConfigGateway,
  GATEWAY_REQUEST_TIMEOUT_MS,
  PRICING_REFRESH_BUDGET_MS,
} from "./vk-janitor-handler";
import { VK_JANITOR_TIMEOUT_SECONDS } from "./vk-janitor-contract";
import { refreshPricing, type ServedModel } from "./pricing-refresh-core";
import { JanitorFailure } from "./vk-janitor-core";

/**
 * The freshness half's deadline, over real transport rather than a fake gateway:
 * a local HTTP server, the same harness `model-metadata-gateway.test.ts` uses.
 *
 * What a fake gateway cannot show is the part that matters here — that the
 * deadline reaches `fetch` and abandons a request already in flight. With only
 * the adapter's per-call bound, a stalled call runs to 60s; a tick makes twelve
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
    // The metadata half runs just before this one, and its own per-call bound is
    // the same 60s. A tick's two halves at their bounds are the number that has
    // to fit `VK_JANITOR_TIMEOUT_SECONDS`; a deploy also runs the config half,
    // which has its own bound rather than this one.
    assert.equal(PRICING_REFRESH_BUDGET_MS, 45_000);
    assert.ok(
      GATEWAY_REQUEST_TIMEOUT_MS + PRICING_REFRESH_BUDGET_MS <
        VK_JANITOR_TIMEOUT_SECONDS * 1000,
      "the metadata half's bound plus the freshness half's budget must fit the function timeout",
    );
  });
});
