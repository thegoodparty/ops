import { test } from "node:test";
import assert from "node:assert/strict";
import { AssumeRoleCommand } from "@aws-sdk/client-sts";
import { assertDeadlineFitsRoleChain, mintBedrockToken } from "./bedrock-token";

const ROLE = "arn:aws:iam::123456789012:role/delegate-bedrock";

const fakeSts = (result: unknown) => {
  const sent: AssumeRoleCommand[] = [];
  return {
    sent,
    sts: {
      send: async (cmd: AssumeRoleCommand) => {
        sent.push(cmd);
        if (result instanceof Error) throw result;
        return result;
      },
    } as never,
  };
};

test("the token is signed from the assumed session, region us-west-2, for at most the chained hour", async () => {
  const { sts, sent } = fakeSts({
    Credentials: { AccessKeyId: "ASIA1", SecretAccessKey: "sec", SessionToken: "sess", Expiration: new Date() },
  });
  let config: unknown;
  const token = await mintBedrockToken(ROLE, "review-42", {
    sts,
    getToken: async (c) => {
      config = c;
      return "bedrock-api-key-abc";
    },
  });
  assert.equal(token, "bedrock-api-key-abc");
  assert.deepEqual(config, {
    credentials: { accessKeyId: "ASIA1", secretAccessKey: "sec", sessionToken: "sess" },
    region: "us-west-2",
    expiresInSeconds: 3600,
  });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].input, { RoleArn: ROLE, RoleSessionName: "review-42", DurationSeconds: 3600 });
});

test("a session name STS would reject is made valid", async () => {
  const { sts, sent } = fakeSts({ Credentials: { AccessKeyId: "a", SecretAccessKey: "b", SessionToken: "c" } });
  await mintBedrockToken(ROLE, "review pr/42 ".repeat(10), { sts, getToken: async () => "t" });
  const name = sent[0].input.RoleSessionName as string;
  assert.match(name, /^[\w+=,.@-]{2,64}$/);
});

test("an STS error rejects, and so does a response with no credentials", async () => {
  await assert.rejects(
    mintBedrockToken(ROLE, "review-1", { sts: fakeSts(new Error("AccessDenied")).sts, getToken: async () => "t" }),
    /AccessDenied/,
  );
  await assert.rejects(
    mintBedrockToken(ROLE, "review-1", { sts: fakeSts({}).sts, getToken: async () => "t" }),
    /no credentials/,
  );
});

test("the deadline check refuses an hour or more only when the role ARN is set", () => {
  const env = { DELEGATE_BEDROCK_ROLE_ARN: ROLE };
  assert.throws(() => assertDeadlineFitsRoleChain(3_600_000, env), /AGENT_DEADLINE_MS/);
  assert.throws(() => assertDeadlineFitsRoleChain(7_200_000, env), /one hour/);
  assert.doesNotThrow(() => assertDeadlineFitsRoleChain(3_599_999, env));
  assert.doesNotThrow(() => assertDeadlineFitsRoleChain(45 * 60 * 1000, env));
  assert.doesNotThrow(() => assertDeadlineFitsRoleChain(7_200_000, {}));
  assert.doesNotThrow(() => assertDeadlineFitsRoleChain(7_200_000, { DELEGATE_BEDROCK_ROLE_ARN: "" }));
});
