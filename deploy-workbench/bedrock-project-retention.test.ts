import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  BEDROCK_PROJECT_NAME,
  BEDROCK_PROJECT_RETENTION_MODE,
  BEDROCK_PROJECT_TAGS,
  createProjectArgs,
  getProjectArgs,
  listProjectsArgs,
  parseProject,
  parseProjectList,
  planProjectRetention,
  reconcileProjectRetention,
  shouldApply,
  updateProjectArgs,
  type BedrockProject,
  type BedrockProjectCli,
} from "./scripts/bedrock-project-retention";

const project = (overrides: Partial<BedrockProject> = {}): BedrockProject => ({
  id: "proj_abc123",
  name: BEDROCK_PROJECT_NAME,
  status: "active",
  dataRetentionMode: "none",
  ...overrides,
});

describe("Bedrock project retention CLI arguments", () => {
  it("always sets project-scope data retention mode=none on create and update", () => {
    const create = createProjectArgs();
    assert.deepEqual(
      create.slice(0, 2),
      ["bedrock", "create-project"],
    );
    const createModeAt = create.indexOf("--data-retention");
    assert.ok(createModeAt > 0, "create must carry --data-retention");
    assert.equal(create[createModeAt + 1], "mode=none");
    assert.ok(create.includes("--name"));
    assert.equal(
      create[create.indexOf("--name") + 1],
      BEDROCK_PROJECT_NAME,
    );

    const update = updateProjectArgs({ projectIdentifier: "proj_abc123" });
    assert.deepEqual(update.slice(0, 2), ["bedrock", "update-project"]);
    const updateModeAt = update.indexOf("--data-retention");
    assert.ok(updateModeAt > 0, "update must carry --data-retention");
    assert.equal(update[updateModeAt + 1], "mode=none");
    assert.ok(
      !update.includes("--name"),
      "UpdateProject accepts exactly one of name or dataRetention; this script sets retention only",
    );
  });

  it("never sends an account-level data retention operation", () => {
    for (const args of [
      createProjectArgs(),
      updateProjectArgs({ projectIdentifier: "proj_abc123" }),
      listProjectsArgs(),
      getProjectArgs({ projectIdentifier: "proj_abc123" }),
    ]) {
      const joined = args.join(" ");
      assert.doesNotMatch(joined, /put-account-data-retention/);
      assert.doesNotMatch(joined, /data-retention$/);
      assert.doesNotMatch(joined, /account/);
    }
    assert.match(createProjectArgs().join(" "), /mode=none/);
    assert.match(
      updateProjectArgs({ projectIdentifier: "proj_abc123" }).join(" "),
      /mode=none/,
    );
  });

  it("tags the project by default and names the account/region explicitly", () => {
    const args = createProjectArgs();
    const tagsAt = args.indexOf("--tags");
    assert.ok(tagsAt > 0);
    assert.deepEqual(JSON.parse(args[tagsAt + 1]), [
      { key: "Environment", value: BEDROCK_PROJECT_TAGS.Environment },
      { key: "Project", value: BEDROCK_PROJECT_TAGS.Project },
    ]);
    assert.equal(args[args.indexOf("--region") + 1], "us-west-2");
    assert.equal(BEDROCK_PROJECT_RETENTION_MODE, "none");
  });
});

describe("parsing Bedrock project responses", () => {
  it("reads project-scope retention mode from list and get responses", () => {
    const parsed = parseProject({
      id: "proj_abc123",
      arn: "arn:aws:bedrock:us-west-2:024901689212:project/proj_abc123",
      name: "bifrost-gateway",
      status: "active",
      createdAt: "2026-12-23T00:00:00+00:00",
      dataRetention: { mode: "none" },
    });
    assert.equal(parsed.id, "proj_abc123");
    assert.equal(parsed.dataRetentionMode, "none");
    assert.equal(parsed.status, "active");

    const list = parseProjectList({
      projectSummaries: [
        {
          id: "proj_abc123",
          name: "bifrost-gateway",
          status: "active",
          dataRetention: { mode: "none" },
        },
      ],
    });
    assert.equal(list.projects.length, 1);
    assert.equal(list.nextToken, undefined);
  });

  it("fails loudly on malformed output rather than assuming compliance", () => {
    assert.throws(() => parseProject({ id: "proj_1", status: "active" }), /name/);
    assert.throws(() => parseProjectList({}), /projectSummaries/);
  });
});

describe("planning the project retention change", () => {
  it("creates the project when no active project has the name", () => {
    assert.equal(
      planProjectRetention([]).kind,
      "create",
    );
    assert.equal(
      planProjectRetention([
        project({ id: "proj_old", status: "archived", dataRetentionMode: "inherit" }),
      ]).kind,
      "create",
    );
  });

  it("is a no-op only when the active project already has mode none", () => {
    assert.equal(planProjectRetention([project()]).kind, "noop");
    const drift = planProjectRetention([
      project({ dataRetentionMode: "inherit" }),
    ]);
    assert.equal(drift.kind, "update");
    if (drift.kind === "update") {
      assert.equal(drift.currentMode, "inherit");
    }
  });

  it("refuses ambiguous duplicate active names instead of guessing", () => {
    const action = planProjectRetention([
      project({ id: "proj_1" }),
      project({ id: "proj_2" }),
    ]);
    assert.equal(action.kind, "ambiguous");
  });
});

describe("reconcileProjectRetention", () => {
  const makeCli = (initial: BedrockProject[]) => {
    const calls: string[] = [];
    let stored = [...initial];
    const cli: BedrockProjectCli = {
      listProjects: async () => {
        calls.push("list");
        return stored;
      },
      createProject: async (name, mode, tags) => {
        calls.push(`create:${name}:${mode}:${JSON.stringify(tags)}`);
        const created = project({
          id: "proj_created",
          name,
          dataRetentionMode: mode,
        });
        stored = [...stored, created];
        return created;
      },
      updateProject: async (projectIdentifier, mode) => {
        calls.push(`update:${projectIdentifier}:${mode}`);
        stored = stored.map((entry) =>
          entry.id === projectIdentifier
            ? { ...entry, dataRetentionMode: mode }
            : entry,
        );
        const updated = stored.find((entry) => entry.id === projectIdentifier);
        assert.ok(updated);
        return updated;
      },
      getProject: async (projectIdentifier) => {
        calls.push(`get:${projectIdentifier}`);
        const found = stored.find((entry) => entry.id === projectIdentifier);
        if (!found) throw new Error("not found");
        return found;
      },
    };
    return { cli, calls };
  };

  it("creates with mode none and verifies it by readback when APPLY is set", async () => {
    const { cli, calls } = makeCli([]);
    const logs: string[] = [];
    const result = await reconcileProjectRetention({
      cli,
      apply: true,
      log: (line) => logs.push(line),
    });
    assert.equal(result.outcome, "created");
    assert.equal(result.exitCode, 0);
    assert.equal(result.projectId, "proj_created");
    assert.deepEqual(calls, [
      "list",
      `create:${BEDROCK_PROJECT_NAME}:none:${JSON.stringify(
        BEDROCK_PROJECT_TAGS,
      )}`,
      "get:proj_created",
    ]);
    assert.match(result.message, /project-scope/);
    assert.match(result.message, /Account-level data retention was not changed/);
    assert.ok(logs.some((line) => line.includes("Verified")));
  });

  it("updates an inherited project to none and verifies it", async () => {
    const { cli, calls } = makeCli([
      project({ dataRetentionMode: "inherit" }),
    ]);
    const result = await reconcileProjectRetention({ cli, apply: true });
    assert.equal(result.outcome, "updated");
    assert.equal(result.exitCode, 0);
    assert.deepEqual(calls, ["list", "update:proj_abc123:none", "get:proj_abc123"]);
  });

  it("does not write in report-only mode and fails on drift", async () => {
    const created = makeCli([]);
    const missing = await reconcileProjectRetention({
      cli: created.cli,
      apply: false,
      error: () => {},
    });
    assert.equal(missing.outcome, "would-create");
    assert.equal(missing.exitCode, 1);
    assert.deepEqual(created.calls, ["list"]);

    const drifted = makeCli([project({ dataRetentionMode: "inherit" })]);
    const drift = await reconcileProjectRetention({
      cli: drifted.cli,
      apply: false,
      error: () => {},
    });
    assert.equal(drift.outcome, "would-update");
    assert.equal(drift.exitCode, 1);
    assert.deepEqual(drifted.calls, ["list"]);
  });

  it("is a no-op when mode none is already stored, and reads nothing else", async () => {
    const { cli, calls } = makeCli([project()]);
    const result = await reconcileProjectRetention({ cli, apply: true });
    assert.equal(result.outcome, "noop");
    assert.equal(result.exitCode, 0);
    assert.deepEqual(calls, ["list"]);
  });

  it("fails when the stored mode fails to stick", async () => {
    const { cli } = makeCli([]);
    cli.getProject = async () => project({ dataRetentionMode: "inherit" });
    const result = await reconcileProjectRetention({
      cli,
      apply: true,
      error: () => {},
    });
    assert.equal(result.outcome, "verification-failed");
    assert.equal(result.exitCode, 1);
    assert.match(result.message, /read back/);
  });

  it("fails on duplicate active project names without changing anything", async () => {
    const { cli, calls } = makeCli([
      project({ id: "proj_1" }),
      project({ id: "proj_2" }),
    ]);
    const result = await reconcileProjectRetention({
      cli,
      apply: true,
      error: () => {},
    });
    assert.equal(result.outcome, "ambiguous");
    assert.equal(result.exitCode, 1);
    assert.deepEqual(calls, ["list"]);
  });
});

describe("shouldApply", () => {
  it("treats APPLY=1 or --apply as applying, and everything else as report-only", () => {
    assert.equal(shouldApply([], {}), false);
    assert.equal(shouldApply(["--apply"], {}), true);
    assert.equal(shouldApply([], { APPLY: "1" }), true);
    assert.equal(shouldApply([], { APPLY: "0" }), false);
  });
});

describe("deploy-workbench deployment wiring", () => {
  const WORKFLOW = fs.readFileSync(
    path.resolve(__dirname, "../.github/workflows/deploy-workbench.yml"),
    "utf8",
  );
  const SOURCE = fs.readFileSync(
    path.resolve(__dirname, "scripts/bedrock-project-retention.ts"),
    "utf8",
  );

  it("runs the project retention apply after the apply and after model enablement", () => {
    const applyStep = "Set the Bedrock project's data retention to none";
    assert.ok(
      WORKFLOW.includes(`- name: ${applyStep}`),
      "deploy-workbench.yml must run the Bedrock project retention script",
    );
    const stepAt = WORKFLOW.indexOf(`- name: ${applyStep}`);
    const enableAt = WORKFLOW.indexOf("- name: Enable Bedrock models");
    const deployAt = WORKFLOW.indexOf("- name: Deploy");
    assert.ok(enableAt > deployAt && stepAt > enableAt, "the retention step must run after the apply and model enablement");
    assert.ok(
      WORKFLOW.includes("APPLY=1 npx --no-install tsx scripts/bedrock-project-retention.ts"),
      "the workflow must apply the explicit project-scope mode, not just report",
    );
    assert.ok(
      WORKFLOW.includes("WORKBENCH_DEPLOY_ROLE_ARN: arn:aws:iam::024901689212:role/pulumi-deploy"),
      "the step must make the same pulumi-deploy hop as the other post-apply checks",
    );
  });

  it("sets only project-scope data retention, never the account-level operation", () => {
    assert.ok(SOURCE.includes("--data-retention"));
    assert.ok(
      SOURCE.includes('BEDROCK_PROJECT_RETENTION_MODE = "none"'),
      "the script must pin the mode to none at project scope",
    );
    assert.ok(
      !/put-account-data-retention/i.test(SOURCE),
      "the script must never call the account-level data retention API",
    );
  });
});
