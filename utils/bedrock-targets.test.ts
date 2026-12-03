import { strict as assert } from "node:assert";
import { test } from "node:test";
import { DELEGATE_MODELS } from "../deploy-infrastructure/delegate-bedrock";
import { INFRASTRUCTURE_ACCOUNT_ID, WORKBENCH_ACCOUNT_ID } from "./accounts";
import { WORKBENCH_MODELS } from "./bedrock-models";
import {
  BEDROCK_TARGET_NAMES,
  BEDROCK_TARGETS,
  selectBedrockTarget,
} from "./bedrock-targets";

test("no TARGET selects the workbench, exactly as before targets existed", () => {
  for (const value of [undefined, "", "  "]) {
    const { name, target } = selectBedrockTarget(value);
    assert.equal(name, "workbench");
    assert.equal(target.accountId, WORKBENCH_ACCOUNT_ID);
    assert.equal(target.models, WORKBENCH_MODELS);
    assert.equal(
      target.deployRoleArn,
      `arn:aws:iam::${WORKBENCH_ACCOUNT_ID}:role/pulumi-deploy`
    );
  }
});

test("TARGET=infrastructure selects the infrastructure account", () => {
  const { name, target } = selectBedrockTarget("infrastructure");
  assert.equal(name, "infrastructure");
  assert.equal(target.accountId, INFRASTRUCTURE_ACCOUNT_ID);
  assert.equal(
    target.deployRoleArn,
    `arn:aws:iam::${INFRASTRUCTURE_ACCOUNT_ID}:role/pulumi-deploy`
  );
});

test("an unknown TARGET throws rather than falling back to the workbench", () => {
  for (const value of ["prod", "Workbench", "toString", "__proto__"]) {
    assert.throws(() => selectBedrockTarget(value), /Unknown TARGET/);
  }
});

test("the infrastructure target subscribes exactly delegate's models", () => {
  const ids = BEDROCK_TARGETS.infrastructure.models.map((m) => m.id).sort();
  const delegate = Object.values(DELEGATE_MODELS)
    .map((m) => m.foundationModelId)
    .sort();
  assert.deepEqual(ids, delegate);
  for (const m of BEDROCK_TARGETS.infrastructure.models) {
    const match = Object.values(DELEGATE_MODELS).find(
      (d) => d.foundationModelId === m.id
    );
    assert.equal(m.invokeId, match?.systemProfileId);
    assert.equal(m.crossRegion, true);
  }
});

test("every target is a distinct account whose deploy role lives in it", () => {
  const accounts = BEDROCK_TARGET_NAMES.map((n) => BEDROCK_TARGETS[n].accountId);
  assert.equal(new Set(accounts).size, accounts.length);
  for (const n of BEDROCK_TARGET_NAMES) {
    const { accountId, deployRoleArn, models } = BEDROCK_TARGETS[n];
    assert.ok(models.length > 0, `${n} has no models`);
    if (deployRoleArn) {
      assert.match(deployRoleArn, new RegExp(`^arn:aws:iam::${accountId}:role/`));
    }
  }
});
