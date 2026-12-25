import type {
  DeploymentAccessSnapshot,
  DesktopLocalExecutionStatus,
} from "@opensteer/protocol/desktop";

/**
 * Whether Standard Opensteer (`app://opensteer`) is required for the window
 * right now because the selected Home is behind a blocking system gate
 * (sign-in, move, account standing, device setup, session confirmation, or
 * removal). These are the ways into a Home, and back into one that stopped
 * answering, so desktop main keeps or switches the window on Standard Opensteer
 * until the blocking state clears: a build the Home published can never stand
 * between the person and getting in.
 */
export function homeUiSystemUiRequired(input: {
  readonly access: DeploymentAccessSnapshot;
  readonly localStatus: DesktopLocalExecutionStatus | null;
}): boolean {
  const { access, localStatus } = input;
  const selected = access.deployments.find(({ id }) => id === access.selectedDeploymentId);
  if (!selected) return true;

  const main = access.mainComputer;
  const account = access.account;
  if (main && account.available) {
    if (account.status === "signed-in") {
      if (main.move) return true;
      if (main.here === "other-account") return true;
      if (main.here === "unlinked" && (main.elsewhere || main.startNew)) return true;
      // What this Mac kept of the Opensteer it moved away from is offered on Standard's screen.
      if (
        main.startNew?.keptFrom &&
        main.startNew.deploymentId === selected.id &&
        selected.statusInfo.status === "offline"
      )
        return true;
    } else {
      const errorKeepsWorkspace =
        account.status === "error" &&
        (main.here === "main" || main.here === "unknown" || !selected.onThisComputer);
      if (!errorKeepsWorkspace) return true;
    }
  } else if (
    selected.source === "account" &&
    account.available &&
    account.status === "signed-out"
  ) {
    return true;
  }

  if (selected.status === "needs-sign-in" || selected.status === "authorizing") return true;
  if (
    selected.source === "account" &&
    account.status !== "signed-in" &&
    selected.status !== "connected"
  )
    return true;

  if (!selected.onThisComputer) {
    if (!localStatus) return true;
    const membership = localStatus.membership;
    if (!membership) return true;
    if (
      membership.state === "none" ||
      membership.state === "removed" ||
      membership.state === "leaving"
    )
      return true;
    if (
      membership.state === "active" &&
      (membership.sessionState === "confirming" || membership.sessionState === "sign-in-again")
    )
      return true;
    if (
      membership.state === "active" &&
      membership.enrolled === false &&
      membership.runnerId === null
    )
      return true;
  }

  return false;
}
