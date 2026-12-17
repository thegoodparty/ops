import * as pulumi from "@pulumi/pulumi";
import * as gcp from "@pulumi/gcp";

/**
 * Drive-shared identity for TechSpeed candidate Sheets (DATA-2855). No project
 * role or Pulumi-managed key: the Databricks connector uses a human-minted key,
 * and Drive sharing is the account's whole reach. The Drive API is declared
 * once by `databricks-ddhq.ts`.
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
