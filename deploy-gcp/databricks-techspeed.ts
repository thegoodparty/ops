import * as pulumi from "@pulumi/pulumi";
import * as gcp from "@pulumi/gcp";

/**
 * Service account Databricks uses to read TechSpeed's candidate Google Sheets
 * from Drive (DATA-2855). It holds no project role and no Pulumi-managed key:
 * its reach is what is shared with it in Drive, and a human mints the key for
 * the Databricks Google Drive connection. The Drive API is already declared by
 * `databricks-ddhq.ts`.
 */
export interface DatabricksTechspeedArgs {
  provider: gcp.Provider;
}

export const DATABRICKS_TECHSPEED_ACCOUNT_ID = "databricks-techspeed-ingest";

export const databricksTechspeed = ({ provider }: DatabricksTechspeedArgs) => {
  const account = new gcp.serviceaccount.Account(
    DATABRICKS_TECHSPEED_ACCOUNT_ID,
    {
      accountId: DATABRICKS_TECHSPEED_ACCOUNT_ID,
      displayName: "Databricks TechSpeed ingest",
      description:
        "Read-only Google Drive access for the Databricks Google Drive " +
        "connection to TechSpeed candidate Google Sheets. Holds no project " +
        "role; access is whatever is shared with it in Drive. Managed by " +
        "thegoodparty/ops deploy-gcp.",
    },
    { provider },
  );

  return {
    email: account.email as pulumi.Output<string>,
  };
};
