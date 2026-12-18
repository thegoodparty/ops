import { describe, it, after, before } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import { GatewayFailure } from "./vk-mint-core";
import {
  createConfigGateway,
  GATEWAY_REQUEST_TIMEOUT_MS,
} from "./vk-janitor-handler";
import { convergeConfig, liveConfigDesiredState } from "./config-convergence-core";

/**
 * The config half's gateway adapter, against real transport rather than a mock
 * of the decision layer: a local HTTP server, the same harness
 * `vk-janitor-gateway.test.ts` uses.
 *
 * What this settles that a fake gateway cannot: the setup-lock header on the
 * routes `/api/config` and `/api/providers` use, the URL shapes (a provider's
 * name and a key's id are path segments and must be escaped), the `keys` wrapper
 * the key list comes back in, and the `404` a provider the gateway does not have
 * answers with. That last one is the difference between "converge what exists"
 * and "fail the deploy because the file names a provider the task has not been
 * restarted onto".
 */

type Recorded = {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: string;
};

describe("the config gateway over real HTTP", () => {
  const requests: Recorded[] = [];
  let responses: Array<{ status: number; body: unknown }> = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const next = responses.shift() ?? { status: 200, body: {} };
      res.writeHead(next.status, { "content-type": "application/json" });
      res.end(JSON.stringify(next.body));
    });
  });

  let baseUrl = "";

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const gateway = () =>
    createConfigGateway({ baseUrl, setupToken: "the-setup-token" });

  const reset = (next: Array<{ status: number; body: unknown }>) => {
    requests.length = 0;
    responses = [...next];
  };

  it("reads the gateway's config with the setup token", async () => {
    reset([{ status: 200, body: { client_config: { enable_logging: true } } }]);
    const config = await gateway().getConfig();

    assert.deepEqual(config, { client_config: { enable_logging: true } });
    assert.equal(requests[0].method, "GET");
    assert.equal(requests[0].url, "/api/config");
    assert.equal(
      requests[0].headers["x-bifrost-setup-token"],
      "the-setup-token",
      "the OSS setup lock's header, the same one the governance client sends",
    );
  });

  it("puts the client config as one JSON body", async () => {
    reset([{ status: 200, body: {} }]);
    const body = { client_config: { enable_logging: true }, framework_config: {} };
    await gateway().putConfig(body);

    assert.equal(requests[0].method, "PUT");
    assert.equal(requests[0].url, "/api/config");
    assert.deepEqual(JSON.parse(requests[0].body), body);
  });

  it("escapes a provider name and a key id in their own path segments", async () => {
    reset([
      { status: 200, body: {} },
      { status: 200, body: {} },
      { status: 200, body: {} },
    ]);
    await gateway().putProvider("custom/provider", { network_config: {} });
    await gateway().putProviderKey("custom/provider", "key/1", { models: ["m"] });
    await gateway().listProviderKeys("custom/provider");

    assert.equal(requests[0].url, "/api/providers/custom%2Fprovider");
    assert.equal(
      requests[1].url,
      "/api/providers/custom%2Fprovider/keys/key%2F1",
    );
    assert.equal(requests[2].url, "/api/providers/custom%2Fprovider/keys");
  });

  it("answers null for a provider the gateway does not have, rather than throwing", async () => {
    // A provider in the file and not in the running task is a boot-only change
    // -- adding one needs its key values -- so it is a skip, not an outage.
    reset([{ status: 404, body: { error: "Provider not found" } }]);
    assert.equal(await gateway().getProvider("bedrock"), null);
  });

  it("unwraps the key list and never retains a key value beyond the response", async () => {
    reset([
      {
        status: 200,
        body: {
          keys: [
            {
              id: "key-1",
              name: "fireworks-primary",
              value: "sk-the-live-credential",
              models: ["m-1"],
              weight: 1,
            },
          ],
          total: 1,
        },
      },
    ]);
    const keys = await gateway().listProviderKeys("fireworks");

    assert.ok(keys, "a 200 must not read as the 404's null");
    assert.equal(keys.length, 1);
    assert.equal(keys[0].id, "key-1");
    assert.equal(keys[0].name, "fireworks-primary");
  });

  it("answers null for a provider's key list when the provider does not exist", async () => {
    // The same `404` `getProvider` answers `null` for. Both routes are nested
    // under the provider, so a provider that is only in the file answers the
    // same way to both reads; throwing here and not there is what made a
    // provider that should be `not-present` fail the whole invocation
    // (`config-convergence-core.ts`, the keys loop).
    reset([{ status: 404, body: { error: "Provider not found" } }]);
    assert.equal(await gateway().listProviderKeys("bedrock"), null);
  });

  it("reads all routing rules, following pages when total_count says there are more", async () => {
    // The bare route takes the non-paginated branch at the pinned tag and
    // returns every rule; a response that reports more rules than it carried is
    // completed page by page rather than read as the whole set.
    reset([
      {
        status: 200,
        body: {
          rules: [{ id: "rule-1", name: "one", cel_expression: "true" }],
          count: 1,
          total_count: 2,
          limit: 1,
          offset: 0,
        },
      },
      {
        status: 200,
        body: {
          rules: [{ id: "rule-2", name: "two", cel_expression: "true" }],
          count: 1,
          total_count: 2,
          limit: 100,
          offset: 1,
        },
      },
    ]);

    const rules = await gateway().listRoutingRules();

    assert.deepEqual(
      rules.map((rule) => rule.id),
      ["rule-1", "rule-2"],
    );
    assert.equal(requests[0].url, "/api/routing/rules");
    assert.equal(
      requests[1].url,
      "/api/routing/rules?limit=100&offset=1",
      "the page request uses the clamped limit and the next offset",
    );
    assert.equal(requests[0].headers["x-bifrost-setup-token"], "the-setup-token");
  });

  it("refuses a routing-rule listing with no rules array instead of reading it as empty", async () => {
    // An unexpected shape must not look like "no rules": the reconciler would
    // try to recreate every declared rule on every deploy.
    reset([{ status: 200, body: { items: [] } }]);
    await assert.rejects(gateway().listRoutingRules(), (error: unknown) => {
      assert.ok(error instanceof GatewayFailure);
      assert.equal(error.status, 200);
      return true;
    });
  });

  it("turns a non-2xx on a write into a status-only failure", async () => {
    reset([{ status: 400, body: { error: "log_retention_days must be at least 1" } }]);
    await assert.rejects(gateway().putConfig({}), (error: unknown) => {
      assert.ok(error instanceof GatewayFailure);
      assert.equal(error.status, 400);
      assert.ok(!error.message.includes("log_retention_days"));
      return true;
    });
  });

  it("forces a pricing sync with a POST and the setup token", async () => {
    reset([{ status: 200, body: { status: "success", message: "pricing synced successfully" } }]);
    await gateway().forcePricingSync();

    assert.equal(
      requests[0].method,
      "POST",
      "`POST /api/pricing/force-sync` at the pinned tag; a GET is a 404 on the route",
    );
    assert.equal(requests[0].url, "/api/pricing/force-sync");
    assert.equal(requests[0].headers["x-bifrost-setup-token"], "the-setup-token");
    assert.equal(requests[0].body, "", "the endpoint takes no input");
  });

  it("turns a refused force-sync into a status-only failure", async () => {
    // The body is never read: it can carry the datasheet URL or an upstream
    // error, and neither belongs in a lambda log line.
    reset([
      {
        status: 500,
        body: { error: "failed to force pricing sync: UNIQUE constraint on pricing" },
      },
    ]);
    await assert.rejects(gateway().forcePricingSync(), (error: unknown) => {
      assert.ok(error instanceof GatewayFailure);
      assert.equal(error.status, 500);
      assert.ok(!error.message.includes("UNIQUE"));
      return true;
    });
  });

  /**
   * `listModelDetails` is the only code that turns `GET /api/models/details`
   * into rows, and the freshness half decides "bare" from what it returns. A
   * wrong wrapper key or a dropped query parameter would make every served model
   * read as bare, force a sync on every tick, and fail the run — while every
   * test that fakes the adapter still passed. So it is exercised here, over real
   * transport.
   */
  it("reads model details with the provider, the model id and the setup token", async () => {
    reset([
      {
        status: 200,
        body: {
          models: [
            {
              name: "accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
              provider: "fireworks",
              context_length: 1_048_576,
              input_cost_per_token: 0.00000045,
            },
            { name: "worker-default", provider: "fireworks" },
          ],
          total: 2,
        },
      },
    ]);

    const rows = await gateway().listModelDetails(
      "fireworks",
      "accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
    );

    assert.equal(requests[0].method, "GET");
    const url = new URL(requests[0].url ?? "", "http://x");
    assert.equal(url.pathname, "/api/models/details");
    assert.equal(url.searchParams.get("provider"), "fireworks");
    assert.equal(
      url.searchParams.get("query"),
      "accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
      "an id with slashes must survive as one parameter value",
    );
    assert.equal(url.searchParams.get("limit"), "20");
    assert.equal(requests[0].headers["x-bifrost-setup-token"], "the-setup-token");
    // The `models` wrapper is unwrapped and every row is returned as it came:
    // picking the exact match is the caller's job, because the route's query is
    // a fuzzy search.
    assert.equal(rows.length, 2);
    assert.equal(rows[0].name, "accounts/fireworks/models/deepseek-v4p1-flash-1017-us");
    assert.equal(rows[1].name, "worker-default");
  });

  it("answers an empty list when the details body carries no models", async () => {
    reset([{ status: 200, body: { total: 0 } }]);
    assert.deepEqual(await gateway().listModelDetails("bedrock", "nothing"), []);
  });

  it("turns a refused details read into a status-only failure", async () => {
    reset([{ status: 500, body: { error: "model catalog not available" } }]);
    await assert.rejects(
      gateway().listModelDetails("bedrock", "global.amazon.ergo-1.0"),
      (error: unknown) => {
        assert.ok(error instanceof GatewayFailure);
        assert.equal(error.status, 500);
        assert.ok(!error.message.includes("catalog"));
        return true;
      },
    );
  });

  it("converges end to end against a real server: one GET, one PUT, one sync, no fragment", async () => {
    // The whole loop over real transport, which is the only place the request
    // shapes and the diff meet. The stored config has a field the file does not
    // name; the body has to carry it back, and the run ends with the one write
    // that is not a diff.
    reset([
      {
        status: 200,
        body: {
          client_config: { enable_logging: false, log_retention_days: 30 },
          framework_config: { pricing_url: "https://example.test/p" },
        },
      },
      { status: 200, body: {} },
      { status: 200, body: { status: "success" } },
    ]);

    const result = await convergeConfig({
      gateway: gateway(),
      desired: liveConfigDesiredState(
        JSON.stringify({ client: { enable_logging: true } }),
      ),
    });

    assert.equal(result.changed, 1);
    assert.deepEqual(result.pricingSync, { outcome: "synced" });
    assert.equal(requests.length, 3);
    assert.deepEqual(
      requests.map((entry) => `${entry.method} ${entry.url}`),
      ["GET /api/config", "PUT /api/config", "POST /api/pricing/force-sync"],
    );
    const body = JSON.parse(requests[1].body);
    assert.deepEqual(body.client_config, {
      enable_logging: true,
      log_retention_days: 30,
    });
    assert.deepEqual(body.framework_config, {
      pricing_url: "https://example.test/p",
    });
  });

  it("abandons a stalled pricing sync instead of waiting for the Lambda's own timeout", async () => {
    // The pull makes the gateway fetch and parse a multi-megabyte datasheet, and
    // a call that never answers used to run until the function's 120s timeout
    // killed the invocation -- which counts as a failed run and, three in a row,
    // pages as "not converging". A bounded client turns it into a refused sync,
    // which is reported and retried on the next tick.
    const hanging = http.createServer(() => {
      // Never responds. Kept open until the client gives up.
    });
    await new Promise<void>((resolve) => hanging.listen(0, "127.0.0.1", resolve));
    const address = hanging.address() as AddressInfo;
    try {
      const started = Date.now();
      await assert.rejects(
        () =>
          createConfigGateway({
            baseUrl: `http://127.0.0.1:${address.port}`,
            setupToken: "the-setup-token",
            requestTimeoutMs: 50,
          }).forcePricingSync(),
        (error: unknown) => error instanceof Error,
      );
      assert.ok(
        Date.now() - started < 5_000,
        "the call was abandoned by the client, not by the test",
      );
    } finally {
      hanging.closeAllConnections();
      await new Promise<void>((resolve) => hanging.close(() => resolve()));
    }
  });

  it("bounds every call at the gateway's own datasheet-fetch timeout by default", () => {
    // Above this the client would wait for work the gateway has already given up
    // on; below it, it would abandon pulls the gateway would have completed.
    assert.equal(GATEWAY_REQUEST_TIMEOUT_MS, 60_000);
  });
});
