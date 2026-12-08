/**
 * The one list of Google Cloud projects this repository manages, keyed by
 * Pulumi stack name.
 *
 * `index.ts` asserts the configured project against this table, and
 * `deploy.sh` reads the same table to set that config, so a stack cannot be
 * added to one without the other. That is deliberately one list and not two:
 * `docs/gcp-pulumi.md` §2.2 and §6.2 record why, and the test beside this file
 * pins the rejection of an unknown stack.
 *
 * Adding a Google Cloud project is a stack, not a Pulumi project (§2.2). It
 * costs one entry here, one `include` entry and one `GCP_DEPLOY_SA_<STACK>`
 * repository variable in `.github/workflows/deploy-gcp.yml`, and one console
 * pass of `docs/gcp-phase-0-runbook.md` for the project's own service account.
 *
 * **A stack name is not free to change.** The repository variable is named
 * after it (`GCP_DEPLOY_SA_MAIN`), and that variable lives in GitHub rather
 * than in this repository, so renaming a stack later is a coordinated edit to
 * this table, the workflow matrix and a repository setting. Choose the name
 * with the project.
 */
export const PROJECTS = {
  // The workload project: where every deploy service account lives and where
  // step 4's resources land. The workload identity pool is in a *different*
  // project (the ops project, number 1035892768767), which hosts no workload
  // and no stack -- see `docs/gcp-phase-0-runbook.md` and §12.1.
  main: "data-engineering-516720",
} as const;

export type GcpStack = keyof typeof PROJECTS;

export const isGcpStack = (value: string): value is GcpStack =>
  Object.hasOwn(PROJECTS, value);
