/**
 * Live check of the sheriff Databricks adapter, run by hand: after setup, and
 * after rotating the `sheriff-databricks` secret (`docs/sheriff-databricks.md`).
 * Not part of the Lambda bundle or the test suite.
 *
 *   export DATABRICKS_ACCOUNT_ID=... DATABRICKS_CLIENT_ID=... DATABRICKS_CLIENT_SECRET=...
 *   npx tsx deploy-infrastructure/sheriff/smoke-databricks.ts \
 *     --me you@goodparty.org --other someone@goodparty.org [--write]
 *
 * Read-only unless --write, which grants `pii_viewer` Assume to --me, checks
 * it, and removes it again.
 */
import { ACCOUNT_SCOPE, ACCOUNTS_HOST, ASSUMER_ROLE, assumersOf, createDatabricksClient, databricksCredentialsFrom, userPrincipal } from "./databricks";
import { ROLES } from "./roles";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const me = arg("me");
const other = arg("other");
const write = process.argv.includes("--write");

let failures = 0;
const check = async (label: string, fn: () => Promise<string | void>) => {
  try {
    const detail = await fn();
    console.log(`PASS ${label}${detail ? `: ${detail}` : ""}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL ${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
};

const main = async () => {
  const credentials = databricksCredentialsFrom(process.env as Record<string, string>);
  if (!credentials || !me) {
    console.error("Set DATABRICKS_ACCOUNT_ID, DATABRICKS_CLIENT_ID, DATABRICKS_CLIENT_SECRET and pass --me <email>.");
    process.exit(2);
  }
  const client = createDatabricksClient(credentials);
  const groups = ROLES.filter((r) => r.system === "databricks").map((r) => r.group);

  for (const email of [me, other].filter(Boolean) as string[]) {
    await check(`find ${email} in workspace SCIM`, async () => {
      const user = await client.findUser(email);
      if (!user) throw new Error("no such user");
      return `principal users/${user.userName}`;
    });
  }

  for (const group of groups) {
    await check(`group id for ${group}`, async () => client.groupId(group));
    await check(`read the ${group} rule set`, async () => {
      const ruleSet = await client.getRuleSet(group);
      return ruleSet.grant_rules?.map((r) => `${r.role} [${r.principals?.length ?? 0}]`).join("; ") || "(no rules)";
    });
  }

  await check(`${ASSUMER_ROLE} is assignable on pii_viewer`, async () => {
    const tokenResponse = await fetch(`${ACCOUNTS_HOST}/oidc/accounts/${credentials.accountId}/v1/token`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `grant_type=client_credentials&scope=${ACCOUNT_SCOPE}`,
    });
    const { access_token } = (await tokenResponse.json()) as { access_token: string };
    const resource = `accounts/${credentials.accountId}/groups/${await client.groupId("pii_viewer")}`;
    const response = await fetch(
      `${ACCOUNTS_HOST}/api/2.0/preview/accounts/${credentials.accountId}/access-control/assignable-roles?resource=${encodeURIComponent(resource)}`,
      { headers: { authorization: `Bearer ${access_token}` } },
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
    const body = (await response.json()) as { roles?: { name: string }[] };
    const names = (body.roles ?? []).map((r) => r.name);
    if (!names.includes(ASSUMER_ROLE)) throw new Error(`not listed; assignable: ${names.join(", ")}`);
    return names.join(", ");
  });

  if (write) {
    const user = await client.findUser(me);
    if (!user) throw new Error(`no user ${me}`);
    const principal = userPrincipal(user.userName);
    const before = (await client.getRuleSet("pii_viewer")).grant_rules ?? [];
    if (assumersOf(before).includes(principal)) {
      console.log("SKIP write test: you already hold pii_viewer Assume outside sheriff, and the test would remove it.");
      process.exit(failures === 0 ? 0 : 1);
    }
    await check("grant pii_viewer Assume", async () => {
      await client.grantAssume("pii_viewer", principal);
      if (!(await client.listAssumers("pii_viewer")).includes(principal)) throw new Error("not on the assumer rule after grant");
    });
    await check("grant again is a no-op", async () => {
      await client.grantAssume("pii_viewer", principal);
    });
    await check("revoke pii_viewer Assume", async () => {
      const removed = await client.revokeAssume("pii_viewer", principal);
      if (!removed) throw new Error("revoke reported already gone");
      if ((await client.listAssumers("pii_viewer")).includes(principal)) throw new Error("still on the assumer rule");
    });
    await check("other rules were kept", async () => {
      const after = (await client.getRuleSet("pii_viewer")).grant_rules ?? [];
      const strip = (rules: typeof before) =>
        JSON.stringify(rules.map((r) => ({ role: r.role, principals: [...(r.principals ?? [])].sort() })).sort((a, b) => a.role.localeCompare(b.role)));
      if (strip(after) !== strip(before)) throw new Error("rule set differs from before the test");
    });
  }

  console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
};

void main();
