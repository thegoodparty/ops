import { WORKBENCH_ACCOUNT_ID } from "../../utils/accounts";
import { assumeRoleEnvironment, runAws } from "./aws-role";

/**
 * Ensure the workbench account has a named Bedrock project whose data
 * retention mode is `none`, at PROJECT scope.
 *
 * Why a script rather than Pulumi. `@pulumi/aws` has no Bedrock Project
 * resource (checked at the pinned provider, 7.23.0: `aws.bedrockmodel` exposes
 * only `InvocationLoggingConfiguration`, and `aws.bedrock` covers inference
 * profiles, guardrails and custom models, not projects). This is the same
 * shape as `scripts/enable-bedrock-models.ts`, which manages model agreements
 * outside Pulumi for the same reason: the control-plane API exists and the
 * provider does not model it. The AWS CLI (`aws bedrock create-project` /
 * `update-project` / `list-projects`) is already on the deploy runner, and the
 * script runs under the same `pulumi-deploy` hop the other post-apply checks
 * make (`scripts/aws-role.ts`), so no new IAM is needed.
 *
 * Scope: PROJECT only. It creates or updates a named project with
 * `dataRetention.mode = none` and reads it back to prove the mode stuck. It
 * never calls any account-level retention operation; the workbench account's
 * bedrock-runtime account mode stays `inherit` and is not the setting this
 * enforces. A project's mode takes precedence over the account's when requests
 * name that project (AWS resolves project, then account, then model default).
 *
 * What this does not do yet: make Bifrost send the project on its inference
 * requests. At the pinned Bifrost tag (`transports/v2.9.2`) `project_id` is
 * honoured only on the Bedrock Mantle surfaces (`bedrock_key_config.project_id`
 * sets the Mantle `OpenAI-Project` header, and `bedrock_mantle_key_config`
 * sets `OpenAI-Project` / `anthropic-workspace-id`). This gateway serves only
 * `global.` cross-region inference profiles on bedrock-runtime (Converse /
 * InvokeModel), which have no Bifrost project-id support at that tag, and
 * Converse ignores `X-Amzn-Bedrock-ProjectIdentifier`. So the project is
 * created and pinned to `none` here, and the gateway wiring is a documented
 * follow-up (see `deploy-workbench/bifrost/README.md`,
 * "Bedrock data retention").
 *
 * Reporting by default and changing nothing; set APPLY=1 (or pass `--apply`)
 * to create or update the project. With `none` already in place the apply path
 * is a no-op, so the workflow can run it on every deploy.
 */

export const BEDROCK_PROJECT_NAME = "bifrost-gateway";
export const BEDROCK_PROJECT_RETENTION_MODE = "none" as const;
/** Matches the workbench provider's defaultTags in `deploy-workbench/index.ts`. */
export const BEDROCK_PROJECT_TAGS: Readonly<Record<string, string>> = {
  Environment: "workbench",
  Project: "workbench",
};
export const DEFAULT_REGION = "us-west-2";
export const DEFAULT_ROLE_ARN = `arn:aws:iam::${WORKBENCH_ACCOUNT_ID}:role/pulumi-deploy`;

/** The subset of a Bedrock project (`ListProjects` / `GetProject`) this script reads. */
export type BedrockProject = {
  id: string;
  name: string;
  status: string;
  arn?: string;
  dataRetentionMode?: string;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const requiredString = (
  value: unknown,
  field: string,
  context: string,
): string => {
  if (typeof value !== "string" || value === "") {
    throw new Error(`${context}: ${field} is missing or not a string`);
  }
  return value;
};

/**
 * Parse one project object. `dataRetention.mode` is read when present so a
 * response that omits it is caught by the readback rather than misread as
 * already compliant.
 */
export const parseProject = (
  raw: unknown,
  context = "bedrock project",
): BedrockProject => {
  if (!isObject(raw)) {
    throw new Error(`${context}: expected a JSON object`);
  }
  const dataRetention = isObject(raw.dataRetention) ? raw.dataRetention : {};
  const mode =
    typeof dataRetention.mode === "string" ? dataRetention.mode : undefined;
  return {
    id: requiredString(raw.id, "id", context),
    name: requiredString(raw.name, "name", context),
    status: requiredString(raw.status, "status", context),
    ...(typeof raw.arn === "string" ? { arn: raw.arn } : {}),
    ...(mode !== undefined ? { dataRetentionMode: mode } : {}),
  };
};

/** Parse one page of `aws bedrock list-projects`. */
export const parseProjectList = (
  raw: unknown,
  context = "bedrock list-projects",
): { projects: BedrockProject[]; nextToken?: string } => {
  if (!isObject(raw)) {
    throw new Error(`${context}: expected a JSON object`);
  }
  const summaries = raw.projectSummaries;
  if (!Array.isArray(summaries)) {
    throw new Error(`${context}: projectSummaries is missing or not an array`);
  }
  return {
    projects: summaries.map((entry, index) =>
      parseProject(entry, `${context}[${index}]`),
    ),
    ...(typeof raw.nextToken === "string" && raw.nextToken !== ""
      ? { nextToken: raw.nextToken }
      : {}),
  };
};

/** AWS CLI arguments. `mode=none` is always explicit, never omitted. */
export const listProjectsArgs = (args: {
  region?: string;
  nextToken?: string;
} = {}): string[] => [
  "bedrock",
  "list-projects",
  "--region",
  args.region ?? DEFAULT_REGION,
  ...(args.nextToken ? ["--next-token", args.nextToken] : []),
  "--output",
  "json",
];

const tagsJson = (tags: Readonly<Record<string, string>>): string =>
  JSON.stringify(
    Object.entries(tags).map(([key, value]) => ({ key, value })),
  );

export const createProjectArgs = (args: {
  name?: string;
  mode?: string;
  tags?: Readonly<Record<string, string>>;
  region?: string;
} = {}): string[] => [
  "bedrock",
  "create-project",
  "--name",
  args.name ?? BEDROCK_PROJECT_NAME,
  "--data-retention",
  `mode=${args.mode ?? BEDROCK_PROJECT_RETENTION_MODE}`,
  "--tags",
  tagsJson(args.tags ?? BEDROCK_PROJECT_TAGS),
  "--region",
  args.region ?? DEFAULT_REGION,
  "--output",
  "json",
];

/**
 * `UpdateProject` takes exactly one of `name` or `dataRetention`, so this
 * deliberately never sends a name.
 */
export const updateProjectArgs = (args: {
  projectIdentifier: string;
  mode?: string;
  region?: string;
}): string[] => [
  "bedrock",
  "update-project",
  "--project-identifier",
  args.projectIdentifier,
  "--data-retention",
  `mode=${args.mode ?? BEDROCK_PROJECT_RETENTION_MODE}`,
  "--region",
  args.region ?? DEFAULT_REGION,
  "--output",
  "json",
];

export const getProjectArgs = (args: {
  projectIdentifier: string;
  region?: string;
}): string[] => [
  "bedrock",
  "get-project",
  "--project-identifier",
  args.projectIdentifier,
  "--region",
  args.region ?? DEFAULT_REGION,
  "--output",
  "json",
];

export type ProjectAction =
  | { kind: "create" }
  | { kind: "update"; project: BedrockProject; currentMode: string }
  | { kind: "noop"; project: BedrockProject }
  | { kind: "ambiguous"; projects: BedrockProject[] };

/**
 * Decide what to do from the account's project list.
 *
 * Names are not unique in Bedrock, so two active projects with our name are
 * ambiguous and a failure rather than a coin flip. Archived projects are
 * ignored: they cannot be updated or used for inference, so a new active
 * project is created instead.
 */
export const planProjectRetention = (
  projects: readonly BedrockProject[],
  desired: { name?: string; mode?: string } = {},
): ProjectAction => {
  const name = desired.name ?? BEDROCK_PROJECT_NAME;
  const mode = desired.mode ?? BEDROCK_PROJECT_RETENTION_MODE;
  const active = projects.filter(
    (project) => project.name === name && project.status === "active",
  );
  if (active.length > 1) return { kind: "ambiguous", projects: active };
  if (active.length === 0) return { kind: "create" };
  const project = active[0];
  if (project.dataRetentionMode === mode) return { kind: "noop", project };
  return {
    kind: "update",
    project,
    currentMode: project.dataRetentionMode ?? "(not reported)",
  };
};

/** The AWS operations the reconciliation needs, injectable for tests. */
export type BedrockProjectCli = {
  listProjects: () => Promise<BedrockProject[]>;
  createProject: (
    name: string,
    mode: string,
    tags: Readonly<Record<string, string>>,
  ) => Promise<BedrockProject>;
  updateProject: (
    projectIdentifier: string,
    mode: string,
  ) => Promise<BedrockProject>;
  getProject: (projectIdentifier: string) => Promise<BedrockProject>;
};

export type ReconcileOutcome =
  | "noop"
  | "created"
  | "updated"
  | "would-create"
  | "would-update"
  | "ambiguous"
  | "verification-failed";

export type ReconcileResult = {
  outcome: ReconcileOutcome;
  exitCode: 0 | 1;
  projectId?: string;
  message: string;
};

/**
 * Reconcile the project and verify the result, without AWS or a clock in it.
 *
 * `apply: false` reports drift and exits non-zero without writing. With
 * `apply: true`, a create or update is followed by a `GetProject` readback and
 * the run succeeds only when the stored mode is exactly `none`.
 */
export const reconcileProjectRetention = async (args: {
  cli: BedrockProjectCli;
  apply: boolean;
  desired?: { name?: string; mode?: string; tags?: Readonly<Record<string, string>> };
  log?: (line: string) => void;
  error?: (line: string) => void;
}): Promise<ReconcileResult> => {
  const log = args.log ?? console.log;
  const error = args.error ?? console.error;
  const name = args.desired?.name ?? BEDROCK_PROJECT_NAME;
  const mode = args.desired?.mode ?? BEDROCK_PROJECT_RETENTION_MODE;
  const tags = args.desired?.tags ?? BEDROCK_PROJECT_TAGS;

  const projects = await args.cli.listProjects();
  const action = planProjectRetention(projects, { name, mode });

  if (action.kind === "ambiguous") {
    const message =
      `Multiple active Bedrock projects are named "${name}" (${action.projects
        .map((project) => project.id)
        .join(", ")}). Project names are not unique in Bedrock; resolve which one ` +
      "is the gateway project before this script can pin its data retention mode. No project was changed.";
    error(message);
    return { outcome: "ambiguous", exitCode: 1, message };
  }

  if (action.kind === "noop") {
    const message = `Bedrock project "${name}" (${action.project.id}) already has project-scope data retention mode "${mode}"; nothing to change.`;
    log(message);
    return {
      outcome: "noop",
      exitCode: 0,
      projectId: action.project.id,
      message,
    };
  }

  if (action.kind === "create" && !args.apply) {
    const message =
      `Bedrock project "${name}" does not exist in this account/region. A project-scope data retention mode of "${mode}" would be set on creation. ` +
      "Reporting only; set APPLY=1 (or --apply) to create it.";
    error(message);
    return { outcome: "would-create", exitCode: 1, message };
  }

  if (action.kind === "update" && !args.apply) {
    const message =
      `Bedrock project "${name}" (${action.project.id}) has project-scope data retention mode "${action.currentMode}", not "${mode}". ` +
      "Reporting only; set APPLY=1 (or --apply) to update it.";
    error(message);
    return {
      outcome: "would-update",
      exitCode: 1,
      projectId: action.project.id,
      message,
    };
  }

  let projectId: string;
  let outcome: "created" | "updated";
  if (action.kind === "create") {
    const created = await args.cli.createProject(name, mode, tags);
    projectId = created.id;
    outcome = "created";
    log(
      `Created Bedrock project "${name}" (${created.id}) with project-scope data retention mode "${mode}".`,
    );
  } else {
    projectId = action.project.id;
    const updated = await args.cli.updateProject(projectId, mode);
    projectId = updated.id;
    outcome = "updated";
    log(
      `Set Bedrock project "${name}" (${projectId}) project-scope data retention mode from "${action.currentMode}" to "${mode}".`,
    );
  }

  const stored = await args.cli.getProject(projectId);
  if (stored.dataRetentionMode !== mode) {
    const message =
      `Bedrock project "${name}" (${stored.id}) read back with project-scope data retention mode "${stored.dataRetentionMode ?? "(not reported)"}", expected "${mode}".`;
    error(message);
    return {
      outcome: "verification-failed",
      exitCode: 1,
      projectId: stored.id,
      message,
    };
  }

  const message = `Verified Bedrock project "${name}" (${stored.id}) has project-scope data retention mode "${mode}". Account-level data retention was not changed.`;
  log(message);
  return { outcome, exitCode: 0, projectId: stored.id, message };
};

const argument = (argv: readonly string[], name: string): string | undefined => {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
};

export const shouldApply = (
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): boolean =>
  argv.includes("--apply") || /^(1|true|yes)$/i.test((env.APPLY ?? "").trim());

/** The real CLI, over the deploy role's assumed credentials. */
export const createBedrockProjectCli = (args: {
  env: NodeJS.ProcessEnv;
  region: string;
}): BedrockProjectCli => {
  const run = (cliArgs: string[]): unknown => {
    const raw = runAws(cliArgs, args.env);
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(
        `aws ${cliArgs.slice(0, 2).join(" ")} returned output that is not JSON`,
      );
    }
  };
  return {
    listProjects: async () => {
      const projects: BedrockProject[] = [];
      let nextToken: string | undefined;
      do {
        const page = parseProjectList(
          run(listProjectsArgs({ region: args.region, nextToken })),
        );
        projects.push(...page.projects);
        nextToken = page.nextToken;
      } while (nextToken);
      return projects;
    },
    createProject: async (name, mode, tags) =>
      parseProject(
        run(
          createProjectArgs({
            name,
            mode,
            tags,
            region: args.region,
          }),
        ),
        "bedrock create-project",
      ),
    updateProject: async (projectIdentifier, mode) =>
      parseProject(
        run(
          updateProjectArgs({
            projectIdentifier,
            mode,
            region: args.region,
          }),
        ),
        "bedrock update-project",
      ),
    getProject: async (projectIdentifier) =>
      parseProject(
        run(
          getProjectArgs({
            projectIdentifier,
            region: args.region,
          }),
        ),
        "bedrock get-project",
      ),
  };
};

export const main = async (
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> => {
  try {
    const roleArn =
      argument(argv, "--role-arn") ??
      process.env.WORKBENCH_DEPLOY_ROLE_ARN ??
      DEFAULT_ROLE_ARN;
    const region =
      argument(argv, "--region") ?? process.env.AWS_REGION ?? DEFAULT_REGION;
    const apply = shouldApply(argv);
    const env = assumeRoleEnvironment(roleArn, "bifrost-bedrock-project");
    const cli = createBedrockProjectCli({ env, region });
    const result = await reconcileProjectRetention({ cli, apply });
    return result.exitCode;
  } catch (error) {
    console.error(
      `the Bedrock project data retention check could not complete: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return 1;
  }
};

if (require.main === module) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(
        `the Bedrock project data retention check could not complete: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      process.exitCode = 1;
    },
  );
}
