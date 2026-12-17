import { it } from "node:test";
import assert from "node:assert/strict";
import * as pulumi from "@pulumi/pulumi";
import * as gcp from "@pulumi/gcp";
import { databricksTechspeed } from "./databricks-techspeed";

it("creates the TechSpeed service account on the stack provider with no key or IAM", async () => {
  const accountEmail = "databricks-techspeed-ingest@example.test";
  const resources: Array<{
    type: string;
    name: string;
    inputs: Record<string, unknown>;
    provider?: string;
  }> = [];
  await pulumi.runtime.setMocks({
    newResource: ({ type, name, inputs, provider }) => {
      resources.push({ type, name, inputs, provider });
      if (type === "gcp:serviceaccount/account:Account") {
        return { id: "service-account", state: { ...inputs, email: accountEmail } };
      }
      return { id: name, state: inputs };
    },
    call: ({ inputs }) => inputs,
  });

  const provider = new gcp.Provider("gcp", { project: "data-engineering-516720" });
  const providerUrn = await new Promise<string>((resolve) => {
    provider.urn.apply(resolve);
  });

  const { email } = databricksTechspeed({ provider });
  const value = await new Promise<string>((resolve) => {
    email.apply(resolve);
  });

  assert.equal(value, accountEmail);
  const account = resources.find(
    ({ type }) => type === "gcp:serviceaccount/account:Account",
  );
  assert.ok(account, "the stack creates no TechSpeed service account");
  assert.equal(account.name, "databricks-techspeed-ingest");
  assert.equal(account.inputs.accountId, "databricks-techspeed-ingest");
  assert.equal(account.inputs.displayName, "Databricks TechSpeed ingest");
  assert.ok(
    (account.provider ?? "").startsWith(`${providerUrn}::`),
    "the service account must use the stack provider",
  );
  assert.equal(
    resources.some(({ type }) => /Key|Iam|IAM/.test(type)),
    false,
    "a key or IAM resource would widen the account beyond Drive sharing",
  );
});
