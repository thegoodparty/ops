import { describe, it, after, before } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import { GatewayFailure } from "./vk-mint-core";
import {
  createMetadataGateway,
  GATEWAY_REQUEST_TIMEOUT_MS,
} from "./vk-janitor-handler";

/**
 * The metadata half's gateway adapter, against real transport rather than a mock
 * of the decision layer: a local HTTP server, the same harness
 * `config-convergence-gateway.test.ts` uses.
 *
 * What this settles that a fake gateway cannot: the setup-lock header the
 * datasheet routes use, the query string `GET /api/models/datasheet/entry`
 * takes (the three identifiers are query parameters, not a path), the `404`s
 * that mean "nothing here yet" rather than an outage, and the `id` escaping on
 * the delete route.
 */

type Recorded = {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: string;
};

describe("the metadata gateway over real HTTP", () => {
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
    createMetadataGateway({ baseUrl, setupToken: "the-setup-token" });

  const reset = (next: Array<{ status: number; body: unknown }>) => {
    requests.length = 0;
    responses = [...next];
  };

  it("reads one datasheet entry with the setup token, as query parameters", async () => {
    reset([
      {
        status: 200,
        body: {
          provider: "bedrock",
          model: "global.amazon.ergo-1.0",
          mode: "chat",
          upstream: { context_length: 868_928 },
          effective: { context_length: 1_000_000 },
          overrides: [],
        },
      },
    ]);

    const entry = await gateway().getDatasheetEntry(
      "bedrock",
      "global.amazon.ergo-1.0",
      "chat",
    );

    assert.equal(requests[0].method, "GET");
    assert.equal(
      requests[0].url,
      "/api/models/datasheet/entry?provider=bedrock&model=global.amazon.ergo-1.0&mode=chat",
    );
    assert.equal(
      requests[0].headers["x-bifrost-setup-token"],
      "the-setup-token",
      "the OSS setup lock's header, the same one the other two clients send",
    );
    assert.deepEqual(entry?.upstream, { context_length: 868_928 });
  });

  it("answers null for the 404 a target with no row and no override produces", async () => {
    // The new-model case: nothing upstream and nothing stored is an answer about
    // the catalog, and the loop applies an override because of it.
    reset([{ status: 404, body: { error: "no datasheet entry" } }]);

    assert.equal(
      await gateway().getDatasheetEntry("bedrock", "m", "chat"),
      null,
    );
  });

  it("throws a status-only failure for any other refusal", async () => {
    reset([{ status: 503, body: { error: "config store unavailable" } }]);

    await assert.rejects(
      () => gateway().getDatasheetEntry("bedrock", "m", "chat"),
      (error: unknown) => error instanceof GatewayFailure && error.status === 503,
    );
  });

  it("puts the override as one JSON body on the overrides route", async () => {
    reset([{ status: 200, body: { message: "Datasheet override saved" } }]);

    await gateway().saveOverride({
      provider: "bedrock",
      model: "global.amazon.ergo-1.0",
      mode: "chat",
      is_custom: true,
      pricing_patch: { context_length: 1_000_000 },
      params_patch: { supports_reasoning: true },
    });

    assert.equal(requests[0].method, "PUT");
    assert.equal(requests[0].url, "/api/models/datasheet/overrides");
    assert.deepEqual(JSON.parse(requests[0].body), {
      provider: "bedrock",
      model: "global.amazon.ergo-1.0",
      mode: "chat",
      is_custom: true,
      pricing_patch: { context_length: 1_000_000 },
      params_patch: { supports_reasoning: true },
    });
    assert.equal(
      requests[0].headers["content-type"],
      "application/json",
    );
  });

  it("escapes the override id on the delete route and treats 404 as absent", async () => {
    reset([
      { status: 200, body: { message: "Datasheet override deleted" } },
      { status: 404, body: { error: "Datasheet override not found" } },
    ]);

    assert.equal(await gateway().deleteOverride("a b/c"), "deleted");
    assert.equal(requests[0].method, "DELETE");
    assert.equal(requests[0].url, "/api/models/datasheet/overrides/a%20b%2Fc");
    assert.equal(
      await gateway().deleteOverride("gone"),
      "absent",
      "already gone is the outcome the caller wanted, not a failed run",
    );
  });

  it("bounds a stalled datasheet call instead of waiting for the Lambda's timeout", async () => {
    // This half runs on every tick and before the pricing refresh, so a call
    // that never answers would hold the whole invocation until the function's
    // 120s kill -- a failed run, which pages three in a row -- and the halves
    // after it would never run. The same bound the config client applies.
    const hanging = http.createServer(() => {
      // Never responds. Kept open until the client gives up.
    });
    await new Promise<void>((resolve) => hanging.listen(0, "127.0.0.1", resolve));
    const address = hanging.address() as AddressInfo;
    try {
      const started = Date.now();
      await assert.rejects(
        () =>
          createMetadataGateway({
            baseUrl: `http://127.0.0.1:${address.port}`,
            setupToken: "the-setup-token",
            requestTimeoutMs: 50,
          }).getDatasheetEntry("bedrock", "m", "chat"),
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

  it("shares one timeout constant with the config client", () => {
    // Two clients, one bound: a second number would drift, and the reasoning
    // (the gateway's own 60s datasheet-fetch bound) is the same for both.
    assert.equal(GATEWAY_REQUEST_TIMEOUT_MS, 60_000);
  });

  it("lists every stored override, paged to the end", async () => {
    // One logical call for the `retired` list, two requests because the route
    // caps `limit` at 500 and reports the total before paging. The rows are what
    // the retiring loop matches a target against, so the id and the three
    // identifiers are the whole contract.
    reset([
      {
        status: 200,
        body: {
          entries: [
            {
              provider: "bedrock",
              model: "global.amazon.ergo-1.0",
              mode: "chat",
              overrides: [
                {
                  id: "override-1",
                  provider: "bedrock",
                  model: "global.amazon.ergo-1.0",
                  mode: "chat",
                },
              ],
            },
          ],
          total_count: 501,
        },
      },
      {
        status: 200,
        body: {
          entries: [
            {
              provider: "openai",
              model: "gpt-4o",
              mode: "chat",
              overrides: [
                { id: "override-2", provider: "openai", model: "gpt-4o", mode: "chat" },
              ],
            },
          ],
          total_count: 501,
        },
      },
    ]);

    const overrides = await gateway().listOverrides();

    assert.deepEqual(overrides, [
      {
        id: "override-1",
        provider: "bedrock",
        model: "global.amazon.ergo-1.0",
        mode: "chat",
      },
      { id: "override-2", provider: "openai", model: "gpt-4o", mode: "chat" },
    ]);
    assert.equal(requests[0].url, "/api/models/datasheet?overridden_only=true&limit=500&offset=0");
    assert.equal(requests[1].url, "/api/models/datasheet?overridden_only=true&limit=500&offset=1");
  });

  it("throws a status-only failure when the override list is refused", async () => {
    reset([{ status: 503, body: { error: "config store unavailable" } }]);

    await assert.rejects(
      () => gateway().listOverrides(),
      (error: unknown) => error instanceof GatewayFailure && error.status === 503,
    );
  });
});
