import * as pulumi from "@pulumi/pulumi";
import * as gcp from "@pulumi/gcp";

/**
 * The Google identity Databricks uses to read DDHQ's election-result drops from
 * Google Drive (DATA-2848, moving that ingest off Airbyte).
 *
 * Step 4 of [`docs/gcp-pulumi.md`](../docs/gcp-pulumi.md): the first real
 * resource, and the answer to §12.1a.
 *
 * What it is: a service account with **no role at all**, plus the Drive API it
 * calls. The Databricks Google Drive connector ("OAuth Service Account" auth)
 * can read only files and folders shared with this account's email, so its
 * reach is exactly what is shared with it in Drive, and nothing in Google
 * Cloud. No domain-wide delegation: the connector does not need it for
 * content shared directly with the account.
 *
 * What it is deliberately not: the key. The connector takes a service-account
 * JSON key, and a `gcp.serviceaccount.Key` here would put the private key in
 * this stack's state under the shared passphrase. The key is minted once by a
 * human (`gcloud iam service-accounts keys create`) and pasted straight into
 * the Databricks connection, the way `docs/google-group-sync-credentials.md`
 * handles its key. Rotating it is the same command, then deleting the old key.
 */
export interface DatabricksDdhqArgs {
  provider: gcp.Provider;
}

export const DATABRICKS_DDHQ_ACCOUNT_ID = "databricks-ddhq-ingest";

export const databricksDdhq = ({ provider }: DatabricksDdhqArgs) => {
  // Already enabled by hand in phase 0 (`docs/gcp-phase-0-runbook.md` §1);
  // declaring it adopts the enablement rather than changing it.
  // `disableOnDestroy: false` so removing this resource from code never turns
  // the API off for anything else in the project that came to rely on it.
  const driveApi = new gcp.projects.Service(
    "drive-api",
    {
      service: "drive.googleapis.com",
      disableOnDestroy: false,
      disableDependentServices: false,
    },
    { provider },
  );

  const account = new gcp.serviceaccount.Account(
    "databricks-ddhq-ingest",
    {
      accountId: DATABRICKS_DDHQ_ACCOUNT_ID,
      displayName: "Databricks DDHQ ingest",
      description:
        "Read-only Google Drive access for the Databricks Lakeflow Connect " +
        "DDHQ pipeline (raw.ddhq). Holds no project role; access is whatever " +
        "is shared with it in Drive. Managed by thegoodparty/ops deploy-gcp.",
    },
    { provider, dependsOn: [driveApi] },
  );

  return {
    email: account.email as pulumi.Output<string>,
  };
};
