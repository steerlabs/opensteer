import type { MobileClient } from "../client/mobile-client.js";
import { deploymentSignInLabel, type DeploymentRow } from "../client/deployment-rows.js";

type DeploymentRecoveryClient = Pick<
  MobileClient,
  "openDeployment" | "refreshDirectory" | "signIn" | "signInAccount"
>;

/** Renews sign-in for a computer whose session ended or needs account authorization. */
export async function runDeploymentRecovery(
  client: DeploymentRecoveryClient,
  row: DeploymentRow,
): Promise<void> {
  if (row.sessionFailure === "account-required" || row.signIn === "account-sign-in") {
    await client.signInAccount();
    await client.refreshDirectory();
    await client.openDeployment(row.deploymentId);
    return;
  }
  await client.signIn(row.deploymentId);
}

export function deploymentRecoveryLabel(row: DeploymentRow): string {
  if (row.sessionFailure === "account-required" || row.signIn === "account-sign-in") {
    return "Sign in with Opensteer";
  }
  return row.signIn === null ? "Try again" : deploymentSignInLabel(row.signIn);
}
